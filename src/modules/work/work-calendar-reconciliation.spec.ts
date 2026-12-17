import { WorkStatus, SubscriptionStatus, SubscriptionBillingCycle } from '@prisma/client';
import { WorkService } from './work.service';

describe('WorkService calendar reconciliation & duplicate prevention', () => {
  const makeHarness = () => {
    let nextWorkId = 100;
    const works: any[] = [];
    const entitlements: any[] = [];
    const subscription = {
      id: 99,
      customerId: 5,
      planId: 10,
      status: SubscriptionStatus.ACTIVE,
      billingCycle: SubscriptionBillingCycle.MONTHLY,
      createdAt: new Date('2026-12-10T10:00:00Z'),
      startDate: new Date('2026-12-13T10:00:00Z'),
      endDate: new Date('2027-01-13T23:59:59Z'),
      customFeatures: null,
      calendarScheduledStartDate: new Date('2026-12-13T10:00:00Z'),
      calendarGenerationStatus: 'GENERATED',
      plan: {
        id: 10,
        name: 'Starter Plan',
        features: [{ name: 'Reels', quantity: 2 }],
      },
      customer: {
        id: 5,
        assignedEmployeeId: 42,
        assignedTeamId: null,
        assignedEmployeeRel: {
          department: { name: 'Production' },
          designation: { name: 'Editor', crmMobileAccess: false },
        },
      },
    };

    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      planEntitlement: {
        findFirst: jest.fn().mockImplementation(async ({ where }) =>
          entitlements.find(
            (e) =>
              e.customerId === where.customerId &&
              e.serviceName === where.serviceName,
          ) || null,
        ),
        create: jest.fn().mockImplementation(async ({ data }) => {
          const row = { id: entitlements.length + 1, ...data };
          entitlements.push(row);
          return row;
        }),
        update: jest.fn().mockImplementation(async ({ where, data }) => {
          const row = entitlements.find((e) => e.id === where.id);
          Object.assign(row, data);
          return row;
        }),
      },
      work: {
        findMany: jest.fn().mockImplementation(async ({ where }) =>
          works.filter(
            (w) =>
              w.customerId === where.customerId &&
              w.subscriptionId === where.subscriptionId &&
              (where.status?.not ? w.status !== where.status.not : true),
          ),
        ),
        create: jest.fn().mockImplementation(async ({ data }) => {
          const row = { id: nextWorkId++, ...data };
          works.push(row);
          return row;
        }),
        update: jest.fn().mockImplementation(async ({ where, data }) => {
          const row = works.find((w) => w.id === where.id);
          Object.assign(row, data);
          return row;
        }),
        count: jest.fn().mockImplementation(async ({ where }) =>
          works.filter(
            (w) =>
              w.customerId === where.customerId &&
              w.subscriptionId === where.subscriptionId &&
              w.entitlementId === where.entitlementId &&
              (where.status?.not ? w.status !== where.status.not : true),
          ).length,
        ),
      },
      workTask: {
        createMany: jest.fn().mockResolvedValue({ count: 3 }),
      },
      team: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
    };

    const prisma = {
      $transaction: jest.fn().mockImplementation(async (fn) => fn(tx)),
      customerSubscription: {
        findFirst: jest.fn().mockResolvedValue(subscription),
        findMany: jest.fn().mockResolvedValue([subscription]),
      },
      work: {
        count: jest.fn().mockImplementation(async ({ where }) =>
          works.filter(
            (w) =>
              w.customerId === where.customerId &&
              w.subscriptionId === where.subscriptionId &&
              (where.status?.not ? w.status !== where.status.not : true),
          ).length,
        ),
        findMany: jest.fn().mockImplementation(async ({ where }) =>
          works.filter((w) => {
            if (where.customerId && w.customerId !== where.customerId) return false;
            if (where.subscriptionId && w.subscriptionId !== where.subscriptionId) return false;
            if (where.status?.not && w.status === where.status.not) return false;
            if (typeof where.status === 'string' && w.status !== where.status) return false;
            return true;
          }),
        ),
      },
    };

    const service = new WorkService(
      prisma as any,
      { notify: jest.fn() } as any,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
    );

    return { service, works };
  };

  it('reconciles repeated date changes in place without duplicates, preserves COMPLETED work, and hides CANCELLED in getCalendar', async () => {
    const { service, works } = makeHarness();

    // 1. Initial reconciliation (13 Dec)
    const r1 = await service.reconcilePlanSchedules(
      5,
      99,
      new Date('2026-12-13T10:00:00Z'),
    );
    expect(r1.success).toBe(true);
    expect(r1.createdCount).toBeGreaterThan(0);
    const initialIds = works.map((w) => w.id);
    const initialCount = works.length;

    // Mark the first activity as COMPLETED and inject a legacy duplicate pending copy
    const completedWork = works[0];
    completedWork.status = WorkStatus.COMPLETED;
    const completedOriginalDate = completedWork.scheduledDate;

    const dupTarget = works[1];
    works.push({
      ...dupTarget,
      id: 9999,
      status: WorkStatus.ASSIGNED,
    });

    // 2. Second date change (15 Dec)
    const r2 = await service.reconcilePlanSchedules(
      5,
      99,
      new Date('2026-12-15T10:00:00Z'),
    );
    expect(r2.success).toBe(true);
    expect(r2.createdCount).toBe(0);
    expect(r2.preservedCount).toBe(1);
    expect(r2.deduplicatedCount).toBe(1);
    expect(completedWork.scheduledDate).toEqual(completedOriginalDate);

    // 3. Third date change (18 Dec)
    const r3 = await service.reconcilePlanSchedules(
      5,
      99,
      new Date('2026-12-18T10:00:00Z'),
    );
    expect(r3.success).toBe(true);
    expect(r3.createdCount).toBe(0);
    expect(r3.deduplicatedCount).toBe(0);

    // Total non-cancelled works equals the original unique activity count, with same IDs
    const activeWorks = works.filter((w) => w.status !== WorkStatus.CANCELLED);
    expect(activeWorks).toHaveLength(initialCount);
    expect(activeWorks.map((w) => w.id)).toEqual(initialIds);

    // Customer App getCalendar must exclude the CANCELLED duplicate
    const calendarResult = await service.getCalendar(5, {});
    expect(calendarResult).toHaveLength(initialCount);
    expect(calendarResult.every((w: any) => w.status !== WorkStatus.CANCELLED)).toBe(true);
  });
});
