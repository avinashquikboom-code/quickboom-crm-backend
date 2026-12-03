import { Test } from '@nestjs/testing';
import { CustomerService } from './customer.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ScheduleService } from '../schedule/schedule.service';
import { QBIdGenerator } from '../auth/qb-id.generator';
import { WorkService } from '../work/work.service';

describe('Customer Active/Inactive Status: Partial & Full Plan Purchases', () => {
  const superAdmin = { id: 1, role: 'SUPER_ADMIN', permissions: ['*'] };

  const makeService = (customers: any[]) => {
    const prisma: any = {
      customer: {
        findMany: jest.fn().mockResolvedValue(customers),
        count: jest.fn().mockResolvedValue(customers.length),
      },
      lead: {
        findMany: jest.fn().mockResolvedValue([]),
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

  const baseCustomer = (id: number, overrides: Record<string, any> = {}) => ({
    id,
    name: `Customer ${id}`,
    companyName: `Company ${id}`,
    email: `c${id}@example.com`,
    phone: '+919876543210',
    isActive: true,
    leadId: 100 + id,
    originLead: { id: 100 + id, status: 'WON', stage: { id: 1, key: 'WON', name: 'Won' } },
    leads: [{ id: 100 + id, status: 'WON', stage: { id: 1, key: 'WON', name: 'Won' }, reminders: [] }],
    users: [],
    works: [],
    tasks: [],
    commissions: [],
    _count: { users: 1, leads: 1, deals: 0, contacts: 1, tasks: 0, tickets: 0 },
    subscriptions: [],
    ...overrides,
  });

  const plan = {
    id: 5,
    name: 'Business Growth Plan',
    code: 'GROWTH',
    monthlyPrice: 9000,
    yearlyPrice: 90000,
  };

  it('keeps WON lead without purchase as INACTIVE and NOT_PURCHASED', async () => {
    const service = await makeService([baseCustomer(1)]);
    const res = await service.findAll({ wonOnly: true, limit: 20 }, superAdmin);
    expect(res.data).toHaveLength(1);
    expect(res.data[0].customerStatus).toBe('INACTIVE');
    expect(res.data[0].subscriptionStatus).toBe('NOT_PURCHASED');
    expect(res.data[0].paymentStatus).toBe('NONE');
    expect(res.meta.counts.active).toBe(0);
    expect(res.meta.counts.inactive).toBe(1);
  });

  it('keeps selected/pending plan without confirmed payment as INACTIVE with PAYMENT PENDING', async () => {
    const futureStart = new Date(Date.now() + 2 * 86400000);
    const futureEnd = new Date(Date.now() + 32 * 86400000);
    const cust = baseCustomer(2, {
      subscriptions: [
        {
          id: 20,
          planId: plan.id,
          plan,
          status: 'PENDING',
          billingCycle: 'MONTHLY',
          startDate: futureStart,
          endDate: futureEnd,
          payments: [{ id: 201, status: 'PENDING', totalAmount: 5310, amount: 4500 }],
          installments: [],
        },
      ],
    });
    const service = await makeService([cust]);
    const res = await service.findAll({ wonOnly: true, limit: 20 }, superAdmin);
    expect(res.data[0].customerStatus).toBe('INACTIVE');
    expect(res.data[0].planName).toBe('Business Growth Plan');
    expect(res.data[0].paymentStatus).toBe('PENDING');
    expect(res.data[0].paidAmount).toBe(0);
    expect(res.data[0].remainingBalance).toBe(10620);
    expect(res.meta.counts.active).toBe(0);
    expect(res.meta.counts.inactive).toBe(1);
  });

  it('marks customer with eligible partial payment (even with 2-day future startDate) as ACTIVE and PARTIALLY_PAID', async () => {
    const futureStart = new Date(Date.now() + 2 * 86400000);
    const futureEnd = new Date(Date.now() + 32 * 86400000);
    const cust = baseCustomer(3, {
      subscriptions: [
        {
          id: 30,
          planId: plan.id,
          plan,
          status: 'ACTIVE',
          billingCycle: 'MONTHLY',
          startDate: futureStart,
          endDate: futureEnd,
          payments: [{ id: 301, status: 'SUCCESS', totalAmount: 5310, amount: 4500 }],
          installments: [
            { id: 1, status: 'PAID', totalAmount: 5310 },
            { id: 2, status: 'DUE', totalAmount: 5310 },
          ],
        },
      ],
    });
    const service = await makeService([cust]);
    const res = await service.findAll({ wonOnly: true, limit: 20 }, superAdmin);
    expect(res.data[0].customerStatus).toBe('ACTIVE');
    expect(res.data[0].subscriptionStatus).toBe('ACTIVE');
    expect(res.data[0].planName).toBe('Business Growth Plan');
    expect(res.data[0].paymentStatus).toBe('PARTIALLY_PAID');
    expect(res.data[0].paidAmount).toBe(5310);
    expect(res.data[0].remainingBalance).toBe(5310);
    expect(res.meta.counts.active).toBe(1);
    expect(res.meta.counts.inactive).toBe(0);
  });

  it('activates PENDING subscription with confirmed partial payment as ACTIVE and PARTIALLY_PAID', async () => {
    const futureStart = new Date(Date.now() + 2 * 86400000);
    const futureEnd = new Date(Date.now() + 32 * 86400000);
    const cust = baseCustomer(4, {
      subscriptions: [
        {
          id: 40,
          planId: plan.id,
          plan,
          status: 'PENDING',
          billingCycle: 'MONTHLY',
          startDate: futureStart,
          endDate: futureEnd,
          payments: [{ id: 401, status: 'PAID', totalAmount: 5310, amount: 4500 }],
          installments: [],
        },
      ],
    });
    const service = await makeService([cust]);
    const res = await service.findAll({ wonOnly: true, limit: 20 }, superAdmin);
    expect(res.data[0].customerStatus).toBe('ACTIVE');
    expect(res.data[0].paymentStatus).toBe('PARTIALLY_PAID');
    expect(res.data[0].paidAmount).toBe(5310);
    expect(res.data[0].remainingBalance).toBe(5310);
  });

  it('marks customer with full payment as ACTIVE and PAID with 0 remaining balance', async () => {
    const futureStart = new Date(Date.now() + 2 * 86400000);
    const futureEnd = new Date(Date.now() + 32 * 86400000);
    const cust = baseCustomer(5, {
      subscriptions: [
        {
          id: 50,
          planId: plan.id,
          plan,
          status: 'ACTIVE',
          billingCycle: 'MONTHLY',
          startDate: futureStart,
          endDate: futureEnd,
          payments: [
            { id: 501, status: 'SUCCESS', totalAmount: 5310, amount: 4500 },
            { id: 502, status: 'SUCCESS', totalAmount: 5310, amount: 4500 },
          ],
          installments: [],
        },
      ],
    });
    const service = await makeService([cust]);
    const res = await service.findAll({ wonOnly: true, limit: 20 }, superAdmin);
    expect(res.data[0].customerStatus).toBe('ACTIVE');
    expect(res.data[0].paymentStatus).toBe('PAID');
    expect(res.data[0].paidAmount).toBe(10620);
    expect(res.data[0].remainingBalance).toBe(0);
  });

  it('keeps customer with failed payment and no qualifying payment as INACTIVE', async () => {
    const futureEnd = new Date(Date.now() + 30 * 86400000);
    const cust = baseCustomer(6, {
      subscriptions: [
        {
          id: 60,
          planId: plan.id,
          plan,
          status: 'PENDING',
          billingCycle: 'MONTHLY',
          startDate: new Date(),
          endDate: futureEnd,
          payments: [{ id: 601, status: 'FAILED', totalAmount: 5310, amount: 4500 }],
          installments: [],
        },
      ],
    });
    const service = await makeService([cust]);
    const res = await service.findAll({ wonOnly: true, limit: 20 }, superAdmin);
    expect(res.data[0].customerStatus).toBe('INACTIVE');
    expect(res.data[0].paymentStatus).toBe('FAILED');
    expect(res.data[0].paidAmount).toBe(0);
  });

  it('keeps cancelled subscription as INACTIVE even with historical payments', async () => {
    const futureEnd = new Date(Date.now() + 20 * 86400000);
    const cust = baseCustomer(7, {
      subscriptions: [
        {
          id: 70,
          planId: plan.id,
          plan,
          status: 'CANCELLED',
          billingCycle: 'MONTHLY',
          startDate: new Date(Date.now() - 10 * 86400000),
          endDate: futureEnd,
          payments: [{ id: 701, status: 'SUCCESS', totalAmount: 5310, amount: 4500 }],
          installments: [],
        },
      ],
    });
    const service = await makeService([cust]);
    const res = await service.findAll({ wonOnly: true, limit: 20 }, superAdmin);
    expect(res.data[0].customerStatus).toBe('INACTIVE');
    expect(res.data[0].subscriptionStatus).toBe('CANCELLED');
  });

  it('keeps expired subscription as INACTIVE even with historical payments', async () => {
    const pastEnd = new Date(Date.now() - 2 * 86400000);
    const cust = baseCustomer(8, {
      subscriptions: [
        {
          id: 80,
          planId: plan.id,
          plan,
          status: 'ACTIVE',
          billingCycle: 'MONTHLY',
          startDate: new Date(Date.now() - 32 * 86400000),
          endDate: pastEnd,
          payments: [{ id: 801, status: 'SUCCESS', totalAmount: 10620, amount: 9000 }],
          installments: [],
        },
      ],
    });
    const service = await makeService([cust]);
    const res = await service.findAll({ wonOnly: true, limit: 20 }, superAdmin);
    expect(res.data[0].customerStatus).toBe('INACTIVE');
    expect(res.data[0].subscriptionStatus).toBe('EXPIRED');
  });
});
