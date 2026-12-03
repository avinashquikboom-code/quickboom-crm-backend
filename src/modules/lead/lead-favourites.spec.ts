import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { LeadService } from './lead.service';
import { LeadRepository } from './lead.repository';

describe('Lead Favourites / Wishlist (Employee-Specific & Tenant-Isolated)', () => {
  const employeeAUser = {
    id: 10,
    customerId: 1,
    role: 'EMPLOYEE',
    employeeId: 101,
    employee: { id: 101 },
  };

  const employeeBUser = {
    id: 20,
    customerId: 1,
    role: 'EMPLOYEE',
    employeeId: 202,
    employee: { id: 202 },
  };

  const makeService = () => {
    const store = new Map<string, { customerId: number; employeeId: number; leadId: number }>();

    const prisma: any = {
      employee: {
        findFirst: jest.fn().mockImplementation(async ({ where }: any) => {
          if (where.userId === 10) return { id: 101 };
          if (where.userId === 20) return { id: 202 };
          return null;
        }),
      },
      visit: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      lead: {
        findMany: jest.fn().mockImplementation(async ({ where }: any) => {
          const favCond = Array.isArray(where?.AND)
            ? where.AND.find((c: any) => c?.favourites?.some)
            : null;
          const allLeads = [
            { id: 1, customerId: 1, title: 'Acme Lead', firstName: 'Acme', lastName: 'Corp', employeeId: 101, status: 'NEW', visits: [] },
            { id: 2, customerId: 1, title: 'Beta Lead', firstName: 'Beta', lastName: 'LLC', employeeId: 202, status: 'HOT_DEAL', visits: [] },
          ];
          if (!favCond) return allLeads;
          const { employeeId, customerId } = favCond.favourites.some;
          return allLeads.filter((l) => store.has(`${customerId}:${employeeId}:${l.id}`));
        }),
        count: jest.fn().mockImplementation(async ({ where }: any) => {
          if (where?.favourites?.some) {
            const { employeeId, customerId } = where.favourites.some;
            return [...store.values()].filter((v) => v.customerId === customerId && v.employeeId === employeeId).length;
          }
          return 2;
        }),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      employeeLeadFavourite: {
        upsert: jest.fn().mockImplementation(async ({ where, create }: any) => {
          const key = `${create.customerId}:${where.employeeId_leadId.employeeId}:${where.employeeId_leadId.leadId}`;
          const rec = { customerId: create.customerId, employeeId: where.employeeId_leadId.employeeId, leadId: where.employeeId_leadId.leadId };
          store.set(key, rec);
          return rec;
        }),
        deleteMany: jest.fn().mockImplementation(async ({ where }: any) => {
          const key = `${where.customerId}:${where.employeeId}:${where.leadId}`;
          const existed = store.delete(key);
          return { count: existed ? 1 : 0 };
        }),
        findFirst: jest.fn().mockImplementation(async ({ where }: any) => {
          const key = `${where.customerId}:${where.employeeId}:${where.leadId}`;
          return store.get(key) || null;
        }),
        findMany: jest.fn().mockImplementation(async ({ where }: any) => {
          return [...store.values()].filter(
            (v) =>
              v.customerId === where.customerId &&
              v.employeeId === where.employeeId &&
              where.leadId.in.includes(v.leadId),
          );
        }),
        count: jest.fn().mockImplementation(async ({ where }: any) => {
          return [...store.values()].filter((v) => v.customerId === where.customerId && v.employeeId === where.employeeId).length;
        }),
      },
      dataCapturePlace: { findMany: jest.fn().mockResolvedValue([]) },
      leadStage: { findMany: jest.fn().mockResolvedValue([]) },
    };

    const repo = new LeadRepository(prisma);
    const service = new LeadService(repo, prisma);
    jest.spyOn(repo, 'findOne').mockImplementation(async (custId: any, id: number) => {
      if (Number(custId) !== 1) return null;
      if (id === 1) {
        return { id: 1, customerId: 1, title: 'Acme Lead', employeeId: 101, assignedToId: 10, visits: [], status: 'NEW' } as any;
      }
      if (id === 2) {
        return { id: 2, customerId: 1, title: 'Beta Lead', employeeId: 202, assignedToId: 20, visits: [], status: 'NEW' } as any;
      }
      return null;
    });

    return { service, prisma, store };
  };

  it('allows Employee A to idempotently favourite Lead 1 without affecting Employee B', async () => {
    const { service, store } = makeService();

    // Employee A taps favourite twice -> idempotent, only 1 record stored
    const res1 = await service.addLeadFavourite(1, 1, employeeAUser);
    const res2 = await service.addLeadFavourite(1, 1, employeeAUser);
    expect(res1).toEqual({ success: true, leadId: 1, isFavourite: true });
    expect(res2).toEqual({ success: true, leadId: 1, isFavourite: true });
    expect(store.size).toBe(1);

    // Employee A sees Lead 1 as favourite
    const listA = await service.getLeads(1, { favouritesOnly: true, includeCounts: true }, employeeAUser);
    expect(listA.data).toHaveLength(1);
    expect(listA.data[0].id).toBe(1);
    expect(listA.data[0].isFavourite).toBe(true);
    expect(listA.meta.favouriteCount).toBe(1);

    // Employee B does NOT see Lead 1 in favourites
    const listB = await service.getLeads(1, { favouritesOnly: true, includeCounts: true }, employeeBUser);
    expect(listB.data).toHaveLength(0);
    expect(listB.meta.favouriteCount).toBe(0);
  });

  it('removes Lead 1 from Employee A favourites and persists removal', async () => {
    const { service } = makeService();
    await service.addLeadFavourite(1, 1, employeeAUser);

    const removed = await service.removeLeadFavourite(1, 1, employeeAUser);
    expect(removed).toEqual({ success: true, leadId: 1, isFavourite: false });

    const status = await service.getLeadFavouriteStatus(1, 1, employeeAUser);
    expect(status).toEqual({ leadId: 1, isFavourite: false });

    const listA = await service.getLeads(1, { favouritesOnly: true }, employeeAUser);
    expect(listA.data).toHaveLength(0);
  });

  it('enforces tenant isolation and employee ownership when favouriting leads', async () => {
    const { service, prisma } = makeService();

    // Cross-tenant attempt -> NotFoundException
    await expect(service.addLeadFavourite(999, 1, employeeAUser)).rejects.toThrow(NotFoundException);

    // Employee B trying to favourite Employee A's unassigned lead -> ForbiddenException
    await expect(service.addLeadFavourite(1, 1, employeeBUser)).rejects.toThrow(ForbiddenException);

    expect(prisma.employeeLeadFavourite.upsert).not.toHaveBeenCalled();
  });
});
