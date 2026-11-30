import { TelecallerTargetsService } from './telecaller-targets.service';
import { summarizeDailyCallTarget } from './telecaller-targets.calculator';

/**
 * Regression for "Admin assigns 10, app shows 5": the only things allowed to change the
 * assigned daily target are policy exclusions and a LIVE approved half-day leave.
 */
describe('daily call target: Admin assignment is the single source of truth', () => {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

  function make(opts: { attendance?: any; leaves?: any[]; assigned?: number | null; completed?: number }) {
    const prisma: any = {
      employee: { findFirst: jest.fn().mockResolvedValue({ id: 7, customerId: 1, userId: 70, departmentId: 3, shift: null }) },
      attendance: { findFirst: jest.fn().mockResolvedValue(opts.attendance ?? null) },
      leaveRequest: { findMany: jest.fn().mockResolvedValue(opts.leaves ?? []) },
      attendancePolicy: { findFirst: jest.fn().mockResolvedValue(null) },
      dailyPerformanceSnapshot: { upsert: jest.fn(async ({ create }) => ({ id: 1, ...create })), findUnique: jest.fn() },
    };
    const service: any = new TelecallerTargetsService(prisma);
    service.getPolicy = jest.fn().mockResolvedValue({ data: {} });
    service.resolveActiveAssignmentsForDate = jest.fn().mockResolvedValue(
      opts.assigned == null ? [] : [{ id: 11, metricKey: 'OUTGOING_CALLS', metricLabel: 'Calls', periodType: 'DAILY', targetValue: opts.assigned, weightage: null }],
    );
    service.getActualCountsForRange = jest.fn().mockResolvedValue({ counts: {}, hasConnectedCalls: false });
    service.getStageLeadCounts = jest.fn().mockResolvedValue({});
    const done = opts.completed ?? 1;
    service.getCallOutcomeCounts = jest.fn().mockResolvedValue({ completed: done, connected: done, notConnected: 0, lost: 0, newStage: 3 });
    return service;
  }

  it('a stale attendance half-day flag with no approved leave does NOT halve the target (10 stays 10)', async () => {
    const service = make({ assigned: 10, attendance: { id: 1, isHalfDayLeave: true, punchIn: new Date() }, leaves: [] });
    const { stats } = await service.computeAndSaveDailySnapshot(1, 7, today);
    expect(stats.dailyTarget).toBe(10);
    expect(summarizeDailyCallTarget(stats.dailyTarget, stats.completedCalls)).toMatchObject({ dailyTarget: 10, completed: 1, achievementPct: 10 });
  });

  it('a live APPROVED half-day leave still applies the configured half-day adjustment', async () => {
    const service = make({ assigned: 10, leaves: [{ id: 5, durationType: 'HALF_DAY', halfDaySession: 'FIRST_HALF', days: 0.5 }] });
    const { stats, perf } = await service.computeAndSaveDailySnapshot(1, 7, today);
    expect(stats.dailyTarget).toBe(5);
    expect(perf.metrics[0]).toMatchObject({ baseTarget: 10, effectiveTarget: 5 });
  });

  it('New-stage leads are not counted as completed calls', async () => {
    const service = make({ assigned: 10, completed: 1 });
    const { stats } = await service.computeAndSaveDailySnapshot(1, 7, today);
    expect(stats.completedCalls).toBe(1);
    expect(stats.newStageLeads).toBe(3);
  });

  it('no assignment means no target (never a default)', async () => {
    const service = make({ assigned: null });
    const { stats } = await service.computeAndSaveDailySnapshot(1, 7, today);
    expect(stats.dailyTarget).toBe(0);
  });

  it.each([
    [10, 1, 10],
    [60, 30, 50],
    [120, 90, 75],
    [100, 100, 100],
    [150, 180, 120],
  ])('target %i, completed %i → %i%%', async (target, completed, pct) => {
    const service = make({ assigned: target, completed });
    const { stats } = await service.computeAndSaveDailySnapshot(1, 7, today);
    expect(stats.dailyTarget).toBe(target);
    expect(summarizeDailyCallTarget(stats.dailyTarget, stats.completedCalls).achievementPct).toBe(pct);
  });
});
