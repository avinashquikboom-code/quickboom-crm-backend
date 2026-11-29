import { LeadStatus } from '@prisma/client';
import { LeadRepository } from './lead.repository';

/**
 * Regression: a pipeline chip count must always equal the number of leads the
 * same stage filter returns (e.g. "Visit Scheduled (1)" but "No leads found").
 */
describe('LeadRepository stage count / list consistency', () => {
  const ALL_STATUSES = Object.values(LeadStatus) as string[];
  const stages = [
    { id: 1, key: 'NEW', name: 'New', customerId: 10 },
    { id: 2, key: 'FOLLOW_UP', name: 'Follow Up', customerId: 10 },
    { id: 3, key: 'VISIT_SCHEDULED', name: 'Visit Scheduled', customerId: 10 },
  ];
  const adminUser = { id: 1, role: 'ADMIN', customerId: 10 };

  function lead(id: number, stageId: number | null, status: string, createdAt = '2026-11-26T05:00:00.000Z') {
    return {
      id, customerId: 10, title: `Lead ${id}`, stageId, status,
      stage: stages.find((s) => s.id === stageId) || null,
      createdAt: new Date(createdAt), images: [], visitPhotos: [], visits: [],
    };
  }

  function createRepo(leads: any[], history: any[] = [], grouped?: any[]) {
    const prisma: any = {
      lead: {
        findMany: jest.fn().mockImplementation(({ where }: any) => {
          const ids = where?.id?.in;
          return Promise.resolve(ids ? leads.filter((l) => ids.includes(l.id)) : leads);
        }),
        count: jest.fn().mockResolvedValue(leads.length),
        groupBy: jest.fn().mockResolvedValue(grouped || []),
      },
      leadStatusHistory: { findMany: jest.fn().mockResolvedValue(history) },
      leadStage: {
        findMany: jest.fn().mockResolvedValue(stages),
        findFirst: jest.fn().mockImplementation(({ where }: any) =>
          Promise.resolve(stages.find((s) => s.id === where?.id) || null)),
      },
    };
    const repo = new LeadRepository(prisma);
    jest.spyOn(repo as any, 'resolveMissingLeadBusinessNames').mockResolvedValue(undefined);
    jest.spyOn(repo as any, 'hydrateLeadContactLinksFromCaptures').mockResolvedValue(undefined);
    jest.spyOn(repo as any, 'attachPlacePhotos').mockResolvedValue(undefined);
    jest.spyOn(repo as any, 'resolveMissingLeadVisitedAndWonEmployees').mockResolvedValue(undefined);
    return { repo, prisma };
  }

  it('counts by stage ID; a stale legacy status on a staged lead is not counted twice', () => {
    const { repo } = createRepo([]);
    const map = repo.buildStageCountMap(
      [
        // Lead sits in Follow Up (stageId 2) but its legacy status still says VISIT_SCHEDULED.
        { stageId: 2, status: 'VISIT_SCHEDULED', count: 1 },
        { stageId: 1, status: 'NEW', count: 4 },
      ],
      stages,
      ALL_STATUSES,
    );
    expect(map['3']).toBe(0); // list for stageId 3 returns nothing, so the chip must show 0
    expect(map['2']).toBe(1);
    expect(map['1']).toBe(4);
    expect(map.ALL).toBe(5);
  });

  it('counts unstaged legacy leads in the stage the list fallback matches', () => {
    const { repo } = createRepo([]);
    const map = repo.buildStageCountMap(
      [{ stageId: null, status: 'VISIT_SCHEDULED', count: 2 }, { stageId: 3, status: 'VISIT_SCHEDULED', count: 1 }],
      stages,
      ALL_STATUSES,
    );
    expect(map['3']).toBe(3);
    expect(map.ALL).toBe(3);
  });

  it('today/all: returns stageCounts with counts, and orders by createdAt then id', async () => {
    const leads = [lead(1, 3, 'VISIT_SCHEDULED'), lead(2, 1, 'NEW')];
    const { repo, prisma } = createRepo(leads, [], [
      { stageId: 3, status: 'VISIT_SCHEDULED', _count: { _all: 1 } },
      { stageId: 1, status: 'NEW', _count: { _all: 1 } },
    ]);
    const res: any = await repo.findAll(10, { dateFilter: 'all', includeCounts: true }, adminUser);
    // Stages with no leads are omitted; clients treat a missing ID as 0.
    expect(res.meta.stageCounts).toEqual({ ALL: 2, '1': 1, '3': 1 });
    expect(prisma.leadStage.findMany).not.toHaveBeenCalled(); // no legacy unstaged rows
    expect(res.meta.counts).toHaveLength(2); // legacy shape preserved for Admin Panel
    expect(prisma.lead.findMany.mock.calls[0][0].orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
  });

  it('historical range: chip counts use the same resolved stage as the filtered list', async () => {
    // Lead 7 is Visit Scheduled now, but on 26 Nov it was still New.
    const leads = [lead(7, 3, 'VISIT_SCHEDULED')];
    const history = [{ leadId: 7, fromStageId: 1, toStageId: 3, fromStatus: 'NEW', toStatus: 'VISIT_SCHEDULED', createdAt: new Date('2026-11-27T06:00:00.000Z') }];
    const range = { dateFilter: 'custom', from: '2026-11-26', to: '2026-11-26', includeCounts: true };

    const counts: any = await createRepo(leads, history).repo.findAll(10, range, adminUser);
    expect(counts.meta.stageCounts['3']).toBe(0);
    expect(counts.meta.stageCounts['1']).toBe(1);

    for (const stage of stages) {
      const res: any = await createRepo(leads, history).repo.findAll(10, { ...range, stageId: String(stage.id) }, adminUser);
      expect(res.meta.total).toBe(counts.meta.stageCounts[String(stage.id)]);
      expect(res.data).toHaveLength(counts.meta.stageCounts[String(stage.id)]);
    }
  });

  it('historical stage filter loads full records for the requested page only', async () => {
    const leads = Array.from({ length: 45 }, (_, i) => lead(100 + i, 1, 'NEW'));
    const { repo, prisma } = createRepo(leads, []);
    const res: any = await repo.findAll(10, { dateFilter: 'yesterday', stageId: '1', page: 2, limit: 20 }, adminUser);
    expect(res.meta.total).toBe(45);
    expect(res.meta.totalPages).toBe(3);
    expect(res.data.map((l: any) => l.id)).toEqual(leads.slice(20, 40).map((l) => l.id));
    const fullCall = prisma.lead.findMany.mock.calls.find((c: any[]) => c[0]?.where?.id?.in);
    expect(fullCall[0].where.id.in).toHaveLength(20);
    expect(fullCall[0].include).toBeDefined();
  });
});
