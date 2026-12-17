import { pickPrimarySubscription, computePaymentGate } from './calendar-visibility.util';
import { WorkService } from './work.service';

const d = (s: string) => new Date(s);

describe('pickPrimarySubscription (multiple subscriptions)', () => {
  const now = d('2026-12-17T00:00:00Z');
  it('prefers the running plan over a newer upcoming one', () => {
    const running = { id: 1, startDate: d('2026-12-01'), endDate: d('2027-12-01'), createdAt: d('2026-11-30') };
    const upcoming = { id: 2, startDate: d('2027-01-10'), endDate: d('2028-01-10'), createdAt: d('2026-12-16') };
    expect(pickPrimarySubscription([upcoming, running], now)!.id).toBe(1);
  });
  it('falls back to nearest upcoming, then newest', () => {
    const a = { id: 1, startDate: d('2027-03-01'), endDate: d('2028-03-01'), createdAt: d('2026-12-10') };
    const b = { id: 2, startDate: d('2027-02-01'), endDate: d('2028-02-01'), createdAt: d('2026-12-11') };
    expect(pickPrimarySubscription([a, b], now)!.id).toBe(2);
    const old1 = { id: 3, startDate: d('2025-01-01'), endDate: d('2025-06-01'), createdAt: d('2025-01-01') };
    const old2 = { id: 4, startDate: d('2025-02-01'), endDate: d('2025-07-01'), createdAt: d('2025-02-01') };
    expect(pickPrimarySubscription([old1, old2], now)!.id).toBe(4);
    expect(pickPrimarySubscription([], now)).toBeNull();
  });
});

describe('computePaymentGate', () => {
  const posSub = (paid: number) => ({
    startDate: d('2026-12-01'),
    invoices: [{ source: 'POS', status: 'PARTIAL', totalAmount: 9999, payments: [{ status: 'SUCCESS', amount: paid }] }],
  });
  it('never locks a POS partial plan (policy already gated generation)', () => {
    const g = computePaymentGate(posSub(5000), false);
    expect(g.fullyPaid).toBe(false);
    expect(g.locked).toBe(false);
  });
  it('locks legacy installment plan beyond day 15 until paid, unless policy allows partial calendar', () => {
    const sub = {
      startDate: d('2026-12-01'),
      installments: [
        { status: 'PAID', totalAmount: 500, installmentNumber: 1 },
        { status: 'PENDING', totalAmount: 500, installmentNumber: 2 },
      ],
    };
    expect(computePaymentGate(sub, false).locked).toBe(true);
    expect(computePaymentGate(sub, true).locked).toBe(false);
  });
  it('is fully paid and unlocked when payments cover the plan', () => {
    const g = computePaymentGate({ startDate: d('2026-12-01'), payments: [{ status: 'SUCCESS', totalAmount: 1180 }] }, false);
    expect(g.fullyPaid).toBe(true);
    expect(g.locked).toBe(false);
  });
});

describe('WorkService.ensureCalendarForSubscription / generation failure + retry', () => {
  function make(opts: { works?: number; invoiceTotal?: number; paid?: number; policy?: any }) {
    const prisma: any = {
      work: { count: jest.fn().mockResolvedValue(opts.works ?? 0) },
      generalSetting: { findFirst: jest.fn().mockResolvedValue(opts.policy ?? null) },
      plan: { findFirst: jest.fn().mockResolvedValue(null) },
      customerSubscription: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn(),
      },
    };
    const svc: any = Object.create(WorkService.prototype);
    svc.prisma = prisma;
    svc.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    return { svc, prisma };
  }
  const sub = (extra: any = {}) => ({
    id: 7, planId: 1, status: 'ACTIVE', calendarGenerationStatus: 'PENDING', startDate: d('2026-12-01'),
    invoices: [], installments: [], payments: [{ status: 'SUCCESS', totalAmount: 1000 }], ...extra,
  });

  it('does nothing when the subscription already has a calendar (idempotent, no overwrite)', async () => {
    const { svc } = make({ works: 5 });
    svc.generatePlanSchedules = jest.fn();
    const r = await svc.ensureCalendarForSubscription(1, sub());
    expect(r.action).toBe('EXISTS');
    expect(svc.generatePlanSchedules).not.toHaveBeenCalled();
  });

  it('generates for a fully paid ACTIVE subscription with no calendar (backfill)', async () => {
    const { svc } = make({});
    svc.generatePlanSchedules = jest.fn().mockResolvedValue({ success: true, createdCount: 8 });
    const r = await svc.ensureCalendarForSubscription(1, sub());
    expect(r).toMatchObject({ action: 'GENERATED', created: 8 });
  });

  it('skips a POS partial plan when policy requires full payment for the calendar', async () => {
    const { svc } = make({});
    svc.generatePlanSchedules = jest.fn();
    const partial = sub({
      payments: [],
      invoices: [{ source: 'POS', status: 'PARTIAL', totalAmount: 9999, payments: [{ status: 'SUCCESS', amount: 5000 }] }],
    });
    const r = await svc.ensureCalendarForSubscription(1, partial);
    expect(r).toMatchObject({ action: 'SKIPPED', reason: 'AWAITING_PAYMENT_PER_POLICY' });
    expect(svc.generatePlanSchedules).not.toHaveBeenCalled();
  });

  it('generates for a POS partial plan when policy allows calendar on partial payment', async () => {
    const { svc } = make({ policy: { partialPaymentActivationPolicy: 'PARTIAL_PAYMENT', partialPaymentCalendarPolicy: 'PARTIAL_PAYMENT' } });
    svc.generatePlanSchedules = jest.fn().mockResolvedValue({ success: true, createdCount: 4 });
    const partial = sub({
      payments: [],
      invoices: [{ source: 'POS', status: 'PARTIAL', totalAmount: 9999, payments: [{ status: 'SUCCESS', amount: 5000 }] }],
    });
    expect((await svc.ensureCalendarForSubscription(1, partial)).action).toBe('GENERATED');
  });

  it('skips non-ACTIVE, cancelled and no-deliverable subscriptions', async () => {
    const { svc } = make({});
    svc.generatePlanSchedules = jest.fn();
    expect((await svc.ensureCalendarForSubscription(1, sub({ status: 'PENDING' }))).reason).toBe('NOT_ACTIVE');
    expect((await svc.ensureCalendarForSubscription(1, sub({ calendarGenerationStatus: 'CANCELLED' }))).reason).toBe('CANCELLED');
    expect((await svc.ensureCalendarForSubscription(1, sub({ calendarGenerationStatus: 'NO_DELIVERABLES' }))).reason).toBe('NO_DELIVERABLES');
  });

  it('records FAILED on generator error, then a retry succeeds without duplicates', async () => {
    const { svc, prisma } = make({});
    let calls = 0;
    svc.generatePlanSchedulesInner = jest.fn().mockImplementation(async () => {
      if (++calls === 1) throw new Error('db down');
      return { success: true, createdCount: 3 };
    });
    const first = await svc.ensureCalendarForSubscription(1, sub());
    expect(first.action).toBe('FAILED');
    expect(prisma.customerSubscription.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { calendarGenerationStatus: 'FAILED' } }),
    );
    const retry = await svc.ensureCalendarForSubscription(1, sub({ calendarGenerationStatus: 'FAILED' }));
    expect(retry).toMatchObject({ action: 'GENERATED', created: 3 });
  });

  it('marks NO_DELIVERABLES when the purchased plan has no quotas', async () => {
    const { svc, prisma } = make({});
    svc.generatePlanSchedulesInner = jest.fn().mockResolvedValue({
      success: true, createdCount: 0, message: 'No deliverable quotas configured in purchased plan.',
    });
    await svc.generatePlanSchedules(1, 7);
    expect(prisma.customerSubscription.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { calendarGenerationStatus: 'NO_DELIVERABLES' } }),
    );
  });
});
