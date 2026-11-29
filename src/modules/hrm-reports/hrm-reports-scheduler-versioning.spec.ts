import { HrmReportsService } from './hrm-reports.service';

/** Freezes Date.now()/new Date() at an IST wall-clock time. */
function atIst(iso: string) {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
  jest.setSystemTime(new Date(`${iso}+05:30`));
}

function makeService(overrides: Record<string, any> = {}) {
  const prisma: any = {
    hrmReportSetting: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn() },
    hrmMonthlyReportRun: { findUnique: jest.fn().mockResolvedValue(null) },
    hrmEmployeeMonthlyReport: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]), update: jest.fn(), create: jest.fn() },
    hrmEmployeeMonthlyReportVersion: { upsert: jest.fn() },
    hrmNotificationDelivery: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 1 }), update: jest.fn((args) => Promise.resolve({ id: 1, ...args.data })) },
    hrmNotificationOutbox: { upsert: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    payroll: { findMany: jest.fn().mockResolvedValue([]) },
    employee: { findMany: jest.fn().mockResolvedValue([]) },
    ...overrides,
  };
  prisma.$transaction = jest.fn((fn: any) => fn(prisma));
  const s3 = { uploadPrivatePdf: jest.fn().mockResolvedValue({}), readPrivateObject: jest.fn().mockResolvedValue(Buffer.from('%PDF-stored')) };
  const notification = { sendPushNotification: jest.fn() };
  const service = new HrmReportsService(prisma, undefined, undefined, s3 as any, undefined, notification as any);
  return { service: service as any, prisma, s3, notification };
}

afterEach(() => jest.useRealTimers());

describe('monthly scheduler timing (Asia/Kolkata)', () => {
  it('is due at 00:00 IST on the 1st after month end, including Feb in leap and non-leap years', () => {
    const { service } = makeService();
    expect(service.autoRunDueAt(2026, 11, '00:00').toISOString()).toBe('2026-11-30T18:30:00.000Z');
    expect(service.autoRunDueAt(2028, 2, '00:00').toISOString()).toBe('2028-02-29T18:30:00.000Z');
    expect(service.autoRunDueAt(2027, 2, '00:00').toISOString()).toBe('2027-02-28T18:30:00.000Z');
    expect(service.autoRunDueAt(2026, 12, '00:00').toISOString()).toBe('2026-12-31T18:30:00.000Z');
  });

  it('does not run on the last day of the month, even late at night', async () => {
    atIst('2026-11-30T23:59:00');
    const { service, prisma } = makeService();
    prisma.hrmReportSetting.findMany.mockResolvedValue([{ customerId: 7, deliveryTime: '00:00' }]);
    const generate = jest.spyOn(service, 'generate').mockResolvedValue({});
    await service.tick();
    expect(generate).not.toHaveBeenCalledWith(7, expect.objectContaining({ month: 11 }));
  });

  it('runs the completed month at midnight on the 1st, once', async () => {
    atIst('2026-12-01T00:01:00');
    const { service, prisma } = makeService();
    prisma.hrmReportSetting.findMany.mockResolvedValue([{ customerId: 7, deliveryTime: '00:00' }]);
    const generate = jest.spyOn(service, 'generate').mockResolvedValue({});
    await service.tick();
    expect(generate).toHaveBeenCalledWith(7, { year: 2026, month: 11, send: true });
    prisma.hrmMonthlyReportRun.findUnique.mockResolvedValue({ id: 1 });
    generate.mockClear();
    await service.tick();
    expect(generate).not.toHaveBeenCalled();
  });

  it('recovers a run missed by downtime within 7 days, but never back-fills older months', async () => {
    atIst('2027-01-05T10:00:00');
    const { service, prisma } = makeService();
    prisma.hrmReportSetting.findMany.mockResolvedValue([{ customerId: 7, deliveryTime: '00:00' }]);
    const generate = jest.spyOn(service, 'generate').mockResolvedValue({});
    await service.tick();
    expect(generate).toHaveBeenCalledWith(7, { year: 2026, month: 12, send: true });
    expect(generate).not.toHaveBeenCalledWith(7, expect.objectContaining({ month: 11 }));
    jest.setSystemTime(new Date('2027-01-09T10:00:00+05:30'));
    generate.mockClear();
    await service.tick();
    expect(generate).not.toHaveBeenCalled();
  });

  it('rejects manual generation for a month that has not ended', async () => {
    atIst('2026-11-30T12:00:00');
    const { service, prisma } = makeService();
    prisma.hrmReportSetting.upsert.mockResolvedValue({});
    await expect(service.generate(7, { year: 2026, month: 11 })).rejects.toThrow(/after the month ends/);
  });
});

describe('versioned report storage', () => {
  const employee = { id: 5 };
  const args = (summary: unknown, extra?: Record<string, unknown>) => [7, employee, 2026, 11, 'SALARY_SUMMARY', 'Salary.pdf', Buffer.from('%PDF-new'), summary, extra];

  it('creates version 1 under a versioned private key', async () => {
    const { service, prisma, s3 } = makeService();
    prisma.hrmEmployeeMonthlyReport.findUnique.mockResolvedValue(null);
    prisma.hrmEmployeeMonthlyReport.create.mockImplementation(({ data }: any) => ({ id: 9, ...data }));
    const saved = await service.storeReport(...args({ net: 100 }, { isProvisional: true }));
    expect(s3.uploadPrivatePdf).toHaveBeenCalledWith(expect.any(Buffer), 'hrm-reports/7/5/2026/11/v1/salary-summary.pdf');
    expect(saved).toMatchObject({ version: 1, isProvisional: true, changed: true });
  });

  it('reuses the stored PDF when content is identical, ignoring generatedAt', async () => {
    const { service, prisma, s3 } = makeService();
    const first = makeService();
    const hash = first.service.contentHash({ net: 100, generatedAt: new Date('2026-12-01') }, false);
    prisma.hrmEmployeeMonthlyReport.findUnique.mockResolvedValue({ id: 9, version: 2, status: 'GENERATED', storageKey: 'hrm-reports/7/5/2026/11/v2/salary-summary.pdf', contentHash: hash, isProvisional: false });
    const saved = await service.storeReport(...args({ net: 100, generatedAt: new Date('2026-12-02') }));
    expect(saved).toMatchObject({ version: 2, changed: false });
    expect(saved.buffer.toString()).toBe('%PDF-stored');
    expect(s3.uploadPrivatePdf).not.toHaveBeenCalled();
  });

  it('archives a provisional version and issues the next one when payroll finalizes', async () => {
    const { service, prisma, s3 } = makeService();
    prisma.hrmEmployeeMonthlyReport.findUnique.mockResolvedValue({ id: 9, version: 1, status: 'GENERATED', storageKey: 'old-key', contentHash: 'old', isProvisional: true, fileName: 'Salary.pdf', summary: {}, generatedAt: new Date() });
    prisma.hrmEmployeeMonthlyReport.update.mockImplementation(({ data }: any) => ({ id: 9, ...data }));
    const saved = await service.storeReport(...args({ net: 120 }, { isProvisional: false, reason: 'PAYROLL_FINALIZED' }));
    expect(prisma.hrmEmployeeMonthlyReportVersion.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ version: 1, storageKey: 'old-key', isProvisional: true, reason: 'PAYROLL_FINALIZED' }) }));
    expect(s3.uploadPrivatePdf).toHaveBeenCalledWith(expect.any(Buffer), 'hrm-reports/7/5/2026/11/v2/salary-summary.pdf');
    expect(saved).toMatchObject({ version: 2, isProvisional: false, changed: true });
  });

  it('never silently replaces a finalized version; force issues a correction', async () => {
    const { service, prisma, s3 } = makeService();
    const final = { id: 9, version: 2, status: 'GENERATED', storageKey: 'final-key', contentHash: 'final', isProvisional: false, fileName: 'Salary.pdf', summary: {}, generatedAt: new Date() };
    prisma.hrmEmployeeMonthlyReport.findUnique.mockResolvedValue(final);
    const kept = await service.storeReport(...args({ net: 999 }));
    expect(kept).toMatchObject({ version: 2, changed: false });
    expect(s3.uploadPrivatePdf).not.toHaveBeenCalled();
    prisma.hrmEmployeeMonthlyReport.update.mockImplementation(({ data }: any) => ({ id: 9, ...data }));
    const corrected = await service.storeReport(...args({ net: 999 }, { force: true }));
    expect(corrected).toMatchObject({ version: 3, changed: true });
    expect(prisma.hrmEmployeeMonthlyReportVersion.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ version: 2, reason: 'REGENERATED' }) }));
  });
});

describe('push delivery status', () => {
  it('records SENT only when a device received the push, and skips employees without an app login', async () => {
    const { service, prisma, notification } = makeService();
    notification.sendPushNotification.mockResolvedValueOnce({ delivered: true }).mockResolvedValueOnce({ delivered: false });
    const meta = { reportType: 'ATTENDANCE', year: 2026, month: 11 };
    await service.sendPush(7, { id: 5, userId: 50 }, 9, 'MONTHLY_ATTENDANCE', 'k1', 'T', 'B', meta);
    await service.sendPush(7, { id: 5, userId: 50 }, 9, 'MONTHLY_ATTENDANCE', 'k2', 'T', 'B', meta);
    await service.sendPush(7, { id: 6, userId: null }, 9, 'MONTHLY_ATTENDANCE', 'k3', 'T', 'B', meta);
    const statuses = prisma.hrmNotificationDelivery.update.mock.calls.map(([call]: any) => call.data.status);
    expect(statuses).toEqual(['SENT', 'SKIPPED', 'SKIPPED']);
    expect(notification.sendPushNotification).toHaveBeenCalledTimes(2);
    expect(notification.sendPushNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: 50, data: expect.objectContaining({ screen: 'monthly_reports', reportId: '9' }) }));
  });
});
