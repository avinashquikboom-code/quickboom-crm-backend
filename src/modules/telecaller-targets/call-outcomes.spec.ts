import {
  classifyLegacyStatus,
  classifyStage,
  summarizeCallOutcomes,
  summarizeDailyCallTarget,
} from './telecaller-targets.calculator';
import { TelecallerTargetsService } from './telecaller-targets.service';

describe('call outcome stage resolution (no admin mapping)', () => {
  it.each([
    [{ key: 'CONNECTED', name: 'Connected' }, 'CONNECTED'],
    [{ key: 'CONTACTED', name: 'Contacted' }, 'CONNECTED'],
    [{ key: 'custom_17', name: 'Not Connected' }, 'NOT_CONNECTED'],
    [{ key: 'NOT_CONNECTED', name: 'NC' }, 'NOT_CONNECTED'],
    [{ key: 'X', name: 'Not Reachable' }, 'NOT_CONNECTED'],
    [{ key: 'RNR', name: 'R.N.R' }, 'NOT_CONNECTED'],
    [{ key: 'LOST', name: 'Lost' }, 'LOST'],
    [{ key: 'X', name: 'Not Interested' }, 'LOST'],
    [{ key: 'NEW', name: 'New' }, 'NEW'],
    [{ key: 'FOLLOW_UP', name: 'Follow-Up' }, null],
    [{ key: 'DISCONNECTED', name: 'Disconnected' }, null],
    [{ key: 'WON', name: 'Won' }, null],
  ])('classifies %j as %s', (stage, expected) => {
    expect(classifyStage(stage)).toBe(expected);
  });

  it('maps legacy history statuses written without a stage id', () => {
    expect(classifyLegacyStatus('CONTACTED')).toBe('CONNECTED');
    expect(classifyLegacyStatus('LOST')).toBe('LOST');
    expect(classifyLegacyStatus('FOLLOW_UP')).toBeNull();
  });
});

describe('summarizeCallOutcomes', () => {
  const at = (h: number) => new Date(Date.UTC(2026, 10, 28, h));

  it('counts each lead once using its latest qualifying stage of the day', () => {
    const res = summarizeCallOutcomes([
      { id: 1, leadId: 10, createdAt: at(4), outcome: 'NOT_CONNECTED' },
      { id: 2, leadId: 10, createdAt: at(5), outcome: 'CONNECTED' },
      { id: 3, leadId: 10, createdAt: at(6), outcome: 'LOST' },
      { id: 4, leadId: 11, createdAt: at(4), outcome: 'NOT_CONNECTED' },
      { id: 5, leadId: 11, createdAt: at(5), outcome: 'NOT_CONNECTED' },
      { id: 6, leadId: 12, createdAt: at(4), outcome: 'CONNECTED' },
      { id: 7, leadId: 12, createdAt: at(7), outcome: null }, // moved on to Follow-Up: still a Connected call
      { id: 8, leadId: 13, createdAt: at(4), outcome: 'NEW' }, // not a call outcome
    ]);
    expect(res).toEqual({ connected: 1, notConnected: 1, lost: 1, completed: 3 });
  });

  it('is order independent and breaks time ties by id', () => {
    const res = summarizeCallOutcomes([
      { id: 9, leadId: 1, createdAt: at(5), outcome: 'LOST' },
      { id: 8, leadId: 1, createdAt: at(5), outcome: 'CONNECTED' },
    ]);
    expect(res).toMatchObject({ lost: 1, connected: 0, completed: 1 });
  });
});

describe('summarizeDailyCallTarget', () => {
  it('matches the spec example: 90 of 120 is 75% with 30 remaining', () => {
    expect(summarizeDailyCallTarget(120, 30 + 40 + 20)).toEqual({
      dailyTarget: 120, completed: 90, remaining: 30, achievementPct: 75, targetCompleted: false,
    });
  });

  it('marks the target completed only once the count reaches DT', () => {
    expect(summarizeDailyCallTarget(120, 119).targetCompleted).toBe(false);
    expect(summarizeDailyCallTarget(120, 120).targetCompleted).toBe(true);
    expect(summarizeDailyCallTarget(120, 130)).toMatchObject({ remaining: 0, achievementPct: 108.33, targetCompleted: true });
    expect(summarizeDailyCallTarget(0, 5)).toMatchObject({ achievementPct: 0, targetCompleted: false });
  });
});

describe('TelecallerTargetsService.getCallOutcomeCounts', () => {
  const make = () => {
    const prisma: any = {
      leadStage: {
        findMany: jest.fn().mockResolvedValue([
          { id: 1, key: 'NEW', name: 'New', isActive: true, deletedAt: null },
          { id: 2, key: 'CONNECTED', name: 'Connected', isActive: true, deletedAt: null },
          { id: 3, key: 'NOT_CONNECTED', name: 'Not Connected', isActive: true, deletedAt: null },
          { id: 4, key: 'LOST', name: 'Lost', isActive: true, deletedAt: null },
          { id: 5, key: 'FOLLOW_UP', name: 'Follow-Up', isActive: true, deletedAt: null },
          { id: 6, key: 'OLD_NC', name: 'Not Reachable', isActive: false, deletedAt: new Date() },
        ]),
      },
      leadStatusHistory: {
        findMany: jest.fn().mockResolvedValue([
          { id: 1, leadId: 100, createdAt: new Date('2026-11-28T04:00:00Z'), toStageId: 3, toStatus: 'NEW' },
          { id: 2, leadId: 100, createdAt: new Date('2026-11-28T05:00:00Z'), toStageId: 2, toStatus: 'CONTACTED' },
          { id: 3, leadId: 101, createdAt: new Date('2026-11-28T05:00:00Z'), toStageId: 6, toStatus: 'NEW' },
          { id: 4, leadId: 102, createdAt: new Date('2026-11-28T05:00:00Z'), toStageId: null, toStatus: 'LOST' },
          { id: 5, leadId: 103, createdAt: new Date('2026-11-28T05:00:00Z'), toStageId: 5, toStatus: 'FOLLOW_UP' },
        ]),
      },
      // Today's New-stage leads; lead 100 was also called (Connected) today.
      lead: { findMany: jest.fn().mockResolvedValue([{ id: 100 }, { id: 200 }, { id: 201 }]) },
    };
    return { prisma, service: new TelecallerTargetsService(prisma) as any };
  };

  it('counts C/NC/L from this employee\'s stage history on the IST day and N from owned New-stage leads created that day', async () => {
    const { prisma, service } = make();
    const res = await service.getCallOutcomeCounts(9, { id: 7, userId: 42 }, '2026-11-28');
    // N excludes lead 100, already counted in C, so Total Calls has no duplicates.
    expect(res).toEqual({ connected: 1, notConnected: 1, lost: 1, completed: 3, newStage: 2 });

    const historyWhere = prisma.leadStatusHistory.findMany.mock.calls[0][0].where;
    expect(historyWhere).toMatchObject({ changedById: 42, lead: { customerId: 9 } });
    // 2026-11-28 00:00 IST .. 23:59:59.999 IST
    expect(historyWhere.createdAt.gte.toISOString()).toBe('2026-11-27T18:30:00.000Z');
    expect(historyWhere.createdAt.lte.toISOString()).toBe('2026-11-28T18:29:59.999Z');

    const leadWhere = prisma.lead.findMany.mock.calls[0][0].where;
    expect(leadWhere).toMatchObject({ customerId: 9, deletedAt: null });
    // Only leads created during this IST day, never carry-forward pipeline leads.
    expect(leadWhere.createdAt.gte.toISOString()).toBe('2026-11-27T18:30:00.000Z');
    expect(leadWhere.createdAt.lte.toISOString()).toBe('2026-11-28T18:29:59.999Z');
    expect(leadWhere.AND[0].OR).toEqual([{ employeeId: 7 }, { assignedToId: 42 }]);
    expect(leadWhere.AND[1].OR).toEqual([{ stageId: { in: [1] } }, { stageId: null, status: 'NEW' }]);
  });

  it('returns zero outcomes (no error) for an employee without a login user', async () => {
    const { prisma, service } = make();
    prisma.lead.findMany.mockResolvedValue([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]);
    const res = await service.getCallOutcomeCounts(9, { id: 7, userId: null }, '2026-11-28');
    expect(res).toEqual({ connected: 0, notConnected: 0, lost: 0, completed: 0, newStage: 4 });
    expect(prisma.leadStatusHistory.findMany).not.toHaveBeenCalled();
  });

  it('just after midnight IST, earlier-day New leads do not count: everything is 0', async () => {
    const { prisma, service } = make();
    prisma.leadStatusHistory.findMany.mockResolvedValue([]);
    // The DB only returns leads matching the createdAt window; none were created yet today.
    prisma.lead.findMany.mockImplementation(({ where }: any) =>
      Promise.resolve(where.createdAt.gte.toISOString() === '2026-11-28T18:30:00.000Z' ? [] : [{ id: 1 }]));
    const res = await service.getCallOutcomeCounts(9, { id: 7, userId: 42 }, '2026-11-29');
    expect(res).toEqual({ connected: 0, notConnected: 0, lost: 0, completed: 0, newStage: 0 });
  });
});

describe('TelecallerTargetsService.getMyDailyRewards card mapping', () => {
  it('returns DT/C/NC/L/C+NC+L/N with achievement from completed calls', async () => {
    const service: any = new TelecallerTargetsService({
      telecallerRewardLedger: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
    } as any);
    service.resolveCustomerId = jest.fn().mockResolvedValue(9);
    service.resolveEmployeeForUser = jest.fn().mockResolvedValue({ id: 7, departmentId: 3 });
    service.resolveRewardPolicy = jest.fn().mockResolvedValue({ employeeId: 7, rewardEligibilityMode: 'CALL_TARGET_ONLY' });
    service.getRewardSlabs = jest.fn().mockResolvedValue({ data: [] });
    service.getMonthlyRewardSummary = jest.fn().mockResolvedValue({});
    service.evaluateAndCreditCallRewards = jest.fn().mockResolvedValue(null);
    service.computeAndSaveDailySnapshot = jest.fn().mockResolvedValue({
      attendance: null,
      perf: { metrics: [], assignedTargetsCount: 1, completedTargetsCount: 0, overallScore: 75, exclusionReason: null },
      stats: { dailyTarget: 120, completedCalls: 90, outgoingCalls: 90, connectedCalls: 30, notConnectedCalls: 40, lostCalls: 20, newStageLeads: 30, dialedCalls: 95, inquiryLeads: 0, visitsScheduled: 0 },
    });

    const { data } = await service.getMyDailyRewards({ id: 42 });
    expect(data).toMatchObject({
      dailyTarget: 120, connected: 30, notConnected: 40, lost: 20, completed: 90, newStage: 30,
      remaining: 30, achievementPct: 75, targetCompleted: false, rewardEligible: false,
    });
    expect(data).not.toHaveProperty('stagesConfigured');
    // Rewards are evaluated on the same completed count and the employee's own DT.
    expect(service.evaluateAndCreditCallRewards).toHaveBeenCalledWith(9, 7, expect.any(String), 90, 30, 120, expect.any(Object));
  });
});
