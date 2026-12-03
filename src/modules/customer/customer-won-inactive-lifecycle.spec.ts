import { Test } from '@nestjs/testing';
import { CustomerService } from './customer.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ScheduleService } from '../schedule/schedule.service';
import { QBIdGenerator } from '../auth/qb-id.generator';
import { WorkService } from '../work/work.service';

describe('Customer WON Lifecycle: Inactive Until Valid Plan Purchase', () => {
  const superAdmin = { id: 1, role: 'SUPER_ADMIN', permissions: ['*'] };

  const makeService = (customers: any[], leads: any[] = []) => {
    const prisma: any = {
      customer: {
        findMany: jest.fn().mockResolvedValue(customers),
        count: jest.fn().mockResolvedValue(customers.length),
      },
      lead: {
        findMany: jest.fn().mockResolvedValue(leads),
      },
      leadStage: {
        findMany: jest.fn().mockResolvedValue([{ id: 1, key: 'WON', name: 'Won' }]),
      },
      employee: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };

    return Test.createTestingModule({
      providers: [
        CustomerService,
        { provide: PrismaService, useValue: prisma },
        { provide: ScheduleService, useValue: {} },
        { provide: QBIdGenerator, useValue: { generateQbId: (id: number) => `QB-${id}` } },
        { provide: WorkService, useValue: {} },
      ],
    })
      .compile()
      .then((m) => m.get(CustomerService));
  };

  it('shows WON lead without subscription as INACTIVE in findAll(wonOnly: true) and getMetrics()', async () => {
    const now = new Date();
    const wonCustomerNoSub = {
      id: 101,
      name: 'Sunrise Traders',
      companyName: 'Sunrise Traders',
      email: 'sunrise@example.com',
      phone: '+919876543210',
      isActive: true,
      leadId: 501,
      createdAt: now,
      updatedAt: now,
      subscriptions: [],
      works: [],
      tasks: [],
      originLead: { id: 501, status: 'WON', stage: { id: 1, key: 'WON', name: 'Won' }, reminders: [] },
      leads: [{ id: 501, status: 'WON', stage: { id: 1, key: 'WON', name: 'Won' }, reminders: [] }],
      users: [],
      commissions: [],
      _count: { users: 1, leads: 1, deals: 0, contacts: 0, tasks: 0 },
    };

    const service = await makeService([wonCustomerNoSub]);

    const listRes = await service.findAll({ wonOnly: true, status: 'ALL' }, superAdmin);
    expect(listRes.items).toHaveLength(1);
    expect(listRes.items[0].customerStatus).toBe('INACTIVE');
    expect(listRes.items[0].subscriptionStatus).toBe('NOT_PURCHASED');

    const metricsRes = await service.getResourceConsumption({ page: 1, limit: 20 });
    expect(metricsRes.summary.activeCustomers).toBe(0);
    expect(metricsRes.summary.completedCustomers).toBe(1);
    expect(metricsRes.items[0].customerStatus).toBe('INACTIVE');
  });

  it('includes unlinked WON leads (missing Customer record) in findAll(wonOnly: true) as INACTIVE', async () => {
    const unlinkedWonLead = {
      id: 777,
      companyName: 'Data Capture Bistro',
      firstName: 'Data',
      lastName: 'Bistro',
      email: 'bistro@example.com',
      phone: '+919900112233',
      status: 'WON',
      stage: { id: 1, key: 'WON', name: 'Won' },
      convertedToCustomerId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      reminders: [],
    };

    const service = await makeService([], [unlinkedWonLead]);
    const listRes = await service.findAll({ wonOnly: true, status: 'INACTIVE' }, superAdmin);
    expect(listRes.items).toHaveLength(1);
    expect(listRes.items[0].companyName).toBe('Data Capture Bistro');
    expect(listRes.items[0].customerStatus).toBe('INACTIVE');
  });

  it('keeps PENDING, EXPIRED, and CANCELLED subscriptions INACTIVE, and activates only valid ACTIVE subscriptions', async () => {
    const now = new Date();
    const future = new Date(now.getTime() + 30 * 86400_000);
    const past = new Date(now.getTime() - 5 * 86400_000);

    const makeCust = (id: number, name: string, sub: any) => ({
      id,
      name,
      companyName: name,
      isActive: true,
      createdAt: now,
      updatedAt: now,
      subscriptions: sub ? [sub] : [],
      works: [],
      tasks: [],
      originLead: { id: id + 1000, status: 'WON', stage: { id: 1, key: 'WON', name: 'Won' }, reminders: [] },
      leads: [{ id: id + 1000, status: 'WON', stage: { id: 1, key: 'WON', name: 'Won' }, reminders: [] }],
      users: [],
      commissions: [],
      _count: { users: 1, leads: 1, deals: 0, contacts: 0, tasks: 0 },
    });

    const pendingCust = makeCust(1, 'Pending Co', { id: 11, status: 'PENDING', planId: 2, plan: { id: 2, name: 'Pro', code: 'PRO', monthlyPrice: 1000 } });
    const expiredCust = makeCust(2, 'Expired Co', { id: 12, status: 'ACTIVE', endDate: past, planId: 2, plan: { id: 2, name: 'Pro', code: 'PRO', monthlyPrice: 1000 } });
    const cancelledCust = makeCust(3, 'Cancelled Co', { id: 13, status: 'CANCELED', endDate: future, planId: 2, plan: { id: 2, name: 'Pro', code: 'PRO', monthlyPrice: 1000 } });
    const activeCust = makeCust(4, 'Paid Active Co', { id: 14, status: 'ACTIVE', startDate: past, endDate: future, planId: 2, plan: { id: 2, name: 'Pro', code: 'PRO', monthlyPrice: 1000 } });

    const service = await makeService([pendingCust, expiredCust, cancelledCust, activeCust]);

    const activeOnly = await service.findAll({ wonOnly: true, status: 'ACTIVE' }, superAdmin);
    expect(activeOnly.items.map((c) => c.name)).toEqual(['Paid Active Co']);

    const inactiveOnly = await service.findAll({ wonOnly: true, status: 'INACTIVE' }, superAdmin);
    expect(inactiveOnly.items.map((c) => c.name).sort()).toEqual(['Cancelled Co', 'Expired Co', 'Pending Co']);

    const metricsRes = await service.getResourceConsumption({ page: 1, limit: 20 });
    expect(metricsRes.summary.activeCustomers).toBe(1);
    expect(metricsRes.summary.completedCustomers).toBe(3);
  });
});
