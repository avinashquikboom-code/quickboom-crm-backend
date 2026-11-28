import { NotFoundException } from '@nestjs/common';
import { TelecallerTargetsService } from './telecaller-targets.service';

const slabs = [
  { id: 1, thresholdPct: 100, rewardPoints: 100 },
  { id: 2, thresholdPct: 125, rewardPoints: 150 },
  { id: 3, thresholdPct: 150, rewardPoints: 250 },
];

describe('Daily Call Rewards', () => {
  const make = (overrides: any = {}) => {
    const prisma: any = {
      telecallerTargetPolicy: { findMany: jest.fn().mockResolvedValue([{ customerId: 1, employeeId: null, departmentId: null, rewardsEnabled: true, pointsPerRupee: 10, conversionInrAmount: 1, rewardEligibilityMode: 'CALL_TARGET_ONLY' }]) },
      telecallerRewardSlab: { findMany: jest.fn().mockResolvedValue(slabs) },
      telecallerRewardLedger: { findUnique: jest.fn().mockResolvedValue(null), upsert: jest.fn(async ({ create }) => create), update: jest.fn() },
      leadStage: {
        findFirst: jest.fn(async ({ where }) => ({ id: where.id })),
        findMany: jest.fn().mockResolvedValue([
          { id: 31, key: 'CONNECTED', name: 'Connected' },
          { id: 32, key: 'FOLLOW_UP', name: 'Follow Up' },
          { id: 33, key: 'VISIT_SCHEDULED', name: 'Visit Scheduled' },
        ]),
      },
      leadStatusHistory: { findMany: jest.fn().mockResolvedValue([{ leadId: 1 }, { leadId: 2 }]) },
      employee: { findMany: jest.fn().mockResolvedValue([{ id: 7, customerId: 1 }]), findFirst: jest.fn().mockResolvedValue({ id: 7, departmentId: 3 }) },
      dailyPerformanceSnapshot: { findUnique: jest.fn().mockResolvedValue(null) },
      ...overrides,
    };
    return { prisma, service: new TelecallerTargetsService(prisma) as any };
  };

  it.each([
    [5, [5, 7, 8]],
    [100, [100, 125, 150]],
    [120, [120, 150, 180]],
  ])('scales slab call counts to an assigned target of %i', (target, expected) => {
    const { service } = make();
    const result = service.slabsForTarget(slabs, target, target);
    expect(result.map((s: any) => s.minCalls)).toEqual(expected);
    expect(result.map((s: any) => s.isCurrent)).toEqual([true, false, false]);
  });

  it('ignores old call-count slabs and awards nothing without a percentage slab', async () => {
    const { prisma, service } = make({
      telecallerRewardSlab: { findMany: jest.fn().mockResolvedValue([{ id: 9, thresholdPct: null, minCalls: 120, rewardPoints: 100 }]) },
    });
    await expect(service.evaluateAndCreditCallRewards(1, 7, '2026-11-28', 500, 0, 5)).resolves.toBeNull();
    expect(prisma.telecallerRewardLedger.upsert).not.toHaveBeenCalled();
    expect(prisma.telecallerRewardLedger.update).not.toHaveBeenCalled();
  });

  it('credits the matching slab, with no fallback points below the first slab', async () => {
    const { prisma, service } = make();
    await expect(service.evaluateAndCreditCallRewards(1, 7, '2026-11-28', 4, 0, 5)).resolves.toBeNull();
    const reward = await service.evaluateAndCreditCallRewards(1, 7, '2026-11-28', 7, 0, 5);
    expect(reward).toMatchObject({ points: 150, incentiveAmount: 15, status: 'PENDING' });
    expect(prisma.telecallerRewardLedger.upsert).toHaveBeenCalledTimes(1);
  });

  it('uses employee slabs before department and company slabs', async () => {
    const own = [{ id: 20, thresholdPct: 100, rewardPoints: 500 }];
    const { prisma, service } = make();
    prisma.telecallerRewardSlab.findMany = jest.fn(async ({ where }) => (where.employeeId === 7 ? own : slabs));
    const reward = await service.evaluateAndCreditCallRewards(1, 7, '2026-11-28', 5, 0, 5);
    expect(reward).toMatchObject({ points: 500, incentiveAmount: 50 });
  });

  it('clears only a pending reward when the target is raised', async () => {
    const pending = make();
    pending.prisma.telecallerRewardLedger.findUnique.mockResolvedValue({ status: 'PENDING', points: 100 });
    await pending.service.evaluateAndCreditCallRewards(1, 7, '2026-11-28', 5, 0, 100);
    expect(pending.prisma.telecallerRewardLedger.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ points: 0, incentiveAmount: 0 }) }));

    const earned = make();
    earned.prisma.telecallerRewardLedger.findUnique.mockResolvedValue({ status: 'EARNED', points: 100 });
    await earned.service.evaluateAndCreditCallRewards(1, 7, '2026-11-28', 5, 0, 100);
    expect(earned.prisma.telecallerRewardLedger.update).not.toHaveBeenCalled();
  });

  it("automatically resolves Connected, Follow Up, and Visit Scheduled stages and counts unique leads moved by this employee during the IST day", async () => {
    const { prisma, service } = make();
    const counts = await service.getStageLeadCounts(1, 55, '2026-11-28', { connectedStageId: null, inquiryStageId: null, visitStageId: null });
    expect(counts).toEqual({ connected: 2, inquiry: 2, visit: 2 });
    const query = prisma.leadStatusHistory.findMany.mock.calls[0][0];
    expect(query.distinct).toEqual(['leadId']);
    expect(query.where).toMatchObject({ changedById: 55, lead: { customerId: 1 } });
    expect(query.where.createdAt.gte.toISOString()).toBe('2026-11-27T18:30:00.000Z');
    expect(query.where.createdAt.lte.toISOString()).toBe('2026-11-28T18:29:59.999Z');
  });

  it('pins non super-admins to their own company', async () => {
    const { service } = make();
    await expect(service.resolveCustomerId({ customerId: 1, role: 'CUSTOMER_ADMIN' }, 2)).resolves.toBe(1);
    await expect(service.resolveCustomerId({ customerId: 1, role: 'SUPER_ADMIN' }, 2)).resolves.toBe(2);
  });

  it("hides another employee's report", async () => {
    const { service } = make({
      dailyPerformanceReport: { findFirst: jest.fn().mockResolvedValue({ employeeId: 8 }) },
      employee: { findFirst: jest.fn().mockResolvedValue({ id: 7 }) },
    });
    await expect(service.assertReportAccess({ id: 3, customerId: 1, role: 'EMPLOYEE' }, 12)).rejects.toThrow(NotFoundException);
  });

  it('at 11:59 PM refreshes today, and after midnight finalises the finished day once', async () => {
    const { service } = make();
    const compute = jest.spyOn(service, 'computeAndSaveDailySnapshot').mockResolvedValue({});
    const close = jest.spyOn(service, 'closeDayForEmployee').mockResolvedValue(undefined);
    service.rolledOverDate = '2026-11-27';

    await service.checkAndRunDayRollover(new Date('2026-11-28T18:28:00Z')); // 11:58 PM IST
    expect(compute).not.toHaveBeenCalled();
    await service.checkAndRunDayRollover(new Date('2026-11-28T18:29:10Z')); // 11:59 PM IST
    expect(compute).toHaveBeenCalledWith(1, 7, '2026-11-28');
    expect(close).not.toHaveBeenCalled();
    await service.checkAndRunDayRollover(new Date('2026-11-28T18:30:30Z')); // 12:00 AM IST
    await service.checkAndRunDayRollover(new Date('2026-11-28T18:31:30Z'));
    expect(close).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledWith(1, 7, '2026-11-28');
  });
});
