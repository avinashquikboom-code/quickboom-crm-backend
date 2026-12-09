import { HrmProjectReminderType, HrmProjectStatus } from '@prisma/client';
import { HrmProjectsService } from './hrm-projects.service';

describe('HrmProjectsService — Project Deadlines, Alerts & Automated Reminders', () => {
  const adminUser = { id: 1, role: 'ADMIN', customerId: 100, name: 'Admin' };

  function createPrismaMock() {
    const reminderLogs: any[] = [];
    const prisma: any = {
      $queryRaw: jest.fn().mockResolvedValue([{ locked: true }]),
      hrmProject: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
      },
      hrmProjectReminderLog: {
        findUnique: jest.fn(async ({ where }) =>
          reminderLogs.find((r) => r.idempotencyKey === where.idempotencyKey) || null,
        ),
        create: jest.fn(async ({ data }) => {
          const row = { id: reminderLogs.length + 1, ...data };
          reminderLogs.push(row);
          return row;
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      hrmProjectDeadlineExtension: {
        create: jest.fn().mockResolvedValue({ id: 1 }),
      },
      hrmProjectAuditLog: {
        create: jest.fn().mockResolvedValue({ id: 1 }),
      },
      hrmProjectAssignment: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      officeExpense: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      officeExpenseProjectAllocation: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      user: {
        findMany: jest.fn().mockResolvedValue([{ id: 99 }]),
      },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    return prisma;
  }

  it('sends 7d, 3d, 1d, 0d, and overdue reminders, marks overdue ACTIVE as DELAYED, and skips completed/cancelled/on-hold', async () => {
    const prisma = createPrismaMock();
    const notificationService = { createNotification: jest.fn().mockResolvedValue(undefined) };
    const svc = new HrmProjectsService(prisma, undefined, notificationService as any);

    // Fixed reference time: 2026-05-10 04:00 UTC (= 09:30 IST on 2026-05-10)
    const now = new Date('2026-05-10T04:00:00.000Z');
    const makeProj = (id: number, code: string, endDay: string, status: HrmProjectStatus, notifyOnHold = false) => ({
      id,
      customerId: 100,
      name: `Project ${code}`,
      code,
      status,
      notifyOnHoldReminders: notifyOnHold,
      expectedEndDate: new Date(`${endDay}T12:00:00.000Z`),
      revisedEndDate: null,
      projectManager: { id: 10, userId: 100 + id },
      assignments: [{ employee: { userId: 200 + id } }],
    });

    prisma.hrmProject.findMany.mockResolvedValue([
      makeProj(1, 'D7', '2026-05-17', HrmProjectStatus.ACTIVE),
      makeProj(2, 'D3', '2026-05-13', HrmProjectStatus.ACTIVE),
      makeProj(3, 'D1', '2026-05-11', HrmProjectStatus.ACTIVE),
      makeProj(4, 'D0', '2026-05-10', HrmProjectStatus.ACTIVE),
      makeProj(5, 'OVR', '2026-05-08', HrmProjectStatus.ACTIVE),
      makeProj(6, 'HLD', '2026-05-11', HrmProjectStatus.ON_HOLD, false),
    ]);

    const res = await svc.runProjectDeadlineReminders(now);
    expect(res.sent).toBe(5);
    expect(res.skipped).toBe(1);

    // Overdue project #5 was marked DELAYED (not COMPLETED)
    expect(prisma.hrmProject.update).toHaveBeenCalledWith({
      where: { id: 5 },
      data: { status: HrmProjectStatus.DELAYED },
    });

    // Verify reminder types recorded
    const types = prisma.hrmProjectReminderLog.create.mock.calls.map((c: any) => c[0].data.reminderType);
    expect(types).toEqual([
      HrmProjectReminderType.DAYS_7,
      HrmProjectReminderType.DAYS_3,
      HrmProjectReminderType.DAY_1,
      HrmProjectReminderType.DUE_TODAY,
      HrmProjectReminderType.OVERDUE,
    ]);

    // Duplicate run on same day must skip all 5 due to idempotencyKey
    const secondRun = await svc.runProjectDeadlineReminders(now);
    expect(secondRun.sent).toBe(0);
    expect(secondRun.skipped).toBe(6);
  });

  it('skips execution cleanly when another backend instance holds the advisory lock', async () => {
    const prisma = createPrismaMock();
    prisma.$queryRaw.mockResolvedValue([{ locked: false }]);
    const svc = new HrmProjectsService(prisma);

    const res = await svc.runProjectDeadlineReminders();
    expect(res).toEqual({ skipped: true, reason: 'LOCK_HELD', sent: 0, failed: 0 });
    expect(prisma.hrmProject.findMany).not.toHaveBeenCalled();
  });

  it('extends project deadline, preserves originalExpectedEndDate, cancels pending reminders, and logs history', async () => {
    const prisma = createPrismaMock();
    const notificationService = { createNotification: jest.fn().mockResolvedValue(undefined) };
    const svc = new HrmProjectsService(prisma, undefined, notificationService as any);

    const originalEnd = new Date('2026-05-10T00:00:00.000Z');
    prisma.hrmProject.findFirst.mockResolvedValue({
      id: 10,
      customerId: 100,
      name: 'QB Suite',
      code: 'QB',
      status: HrmProjectStatus.DELAYED,
      expectedEndDate: originalEnd,
      originalExpectedEndDate: null,
      revisedEndDate: null,
      technologies: [],
      resourceRequirements: [],
      assignments: [],
      milestones: [],
      tasks: [],
      documents: [],
      auditLogs: [],
      deadlineExtensions: [],
      reminderLogs: [],
    });
    prisma.hrmProjectAssignment.findMany.mockResolvedValue([{ employee: { userId: 55 } }]);

    await svc.extendProjectDeadline(
      100,
      10,
      { newEndDate: '2027-06-15', reason: 'Client requested additional module' },
      adminUser,
    );

    expect(prisma.hrmProject.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 10 },
        data: expect.objectContaining({
          originalExpectedEndDate: originalEnd,
          revisedEndDate: new Date('2027-06-15'),
          status: HrmProjectStatus.ACTIVE,
        }),
      }),
    );
    expect(prisma.hrmProjectDeadlineExtension.create).toHaveBeenCalled();
    expect(prisma.hrmProjectReminderLog.updateMany).toHaveBeenCalled();
    expect(prisma.hrmProjectAuditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'DEADLINE_EXTENDED' }),
      }),
    );
    expect(notificationService.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 55 }),
    );
  });

  it('computes deadline alert levels (GREEN, YELLOW, ORANGE, RED, GREY) and summary counts', async () => {
    const prisma = createPrismaMock();
    const svc = new HrmProjectsService(prisma);

    const now = new Date('2026-05-10T04:00:00.000Z');
    expect(
      svc.computeDeadlineMeta({ expectedEndDate: new Date('2026-05-25T00:00:00.000Z'), status: 'ACTIVE' }, now).alertLevel,
    ).toBe('GREEN');
    expect(
      svc.computeDeadlineMeta({ expectedEndDate: new Date('2026-05-16T00:00:00.000Z'), status: 'ACTIVE' }, now).alertLevel,
    ).toBe('YELLOW');
    expect(
      svc.computeDeadlineMeta({ expectedEndDate: new Date('2026-05-12T00:00:00.000Z'), status: 'ACTIVE' }, now).alertLevel,
    ).toBe('ORANGE');
    expect(
      svc.computeDeadlineMeta({ expectedEndDate: new Date('2026-05-10T00:00:00.000Z'), status: 'ACTIVE' }, now).alertLevel,
    ).toBe('RED');
    expect(
      svc.computeDeadlineMeta({ expectedEndDate: new Date('2026-05-08T00:00:00.000Z'), status: 'COMPLETED' }, now).alertLevel,
    ).toBe('GREY');
  });
});
