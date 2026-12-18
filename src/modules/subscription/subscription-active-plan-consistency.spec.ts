import { SubscriptionBillingCycle, SubscriptionStatus } from '@prisma/client';
import { SubscriptionService } from './subscription.service';
import { buildSubscriptionEntry } from '../customer/customer-plans.util';

describe('My Active Plan (getCurrentSubscription) vs Your Plans (buildSubscriptionEntry) Consistency', () => {
  const basePlan = {
    id: 4,
    name: 'Spark',
    code: 'SPARK',
    monthlyPrice: 4999,
    yearlyPrice: 49999,
    features: ['Social Media', 'Analytics'],
  };

  function makeServiceWithSub(sub: any) {
    const prisma: any = {
      customerSubscription: {
        findFirst: jest.fn().mockResolvedValue(sub),
      },
      customPlanOrder: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };
    return new SubscriptionService(prisma, {} as any, {} as any);
  }

  it('matches Your Plans for POS full payment (POS-2026-69764353) even when sub.paidAmount is stale 0', async () => {
    const now = new Date();
    const end = new Date(now.getTime() + 30 * 86400000);
    const sub = {
      id: 77,
      customerId: 170,
      planId: 4,
      plan: basePlan,
      status: SubscriptionStatus.ACTIVE,
      billingCycle: SubscriptionBillingCycle.MONTHLY,
      startDate: now,
      endDate: end,
      duration: 1,
      durationUnit: 'MONTH',
      originalAmount: 4999,
      paidAmount: 0, // stale summary field!
      customPlanOrders: [],
      installments: [],
      payments: [],
      invoices: [
        {
          id: 901,
          invoiceNo: 'POS-2026-69764353',
          source: 'POS',
          status: 'PAID',
          totalAmount: 5899,
          paidAmount: 5899,
          balanceAmount: 0,
          deletedAt: null,
          payments: [
            { id: 1, amount: 5899, refundedAmount: 0, status: 'CONFIRMED', paymentMethod: 'UPI' },
          ],
        },
      ],
    };

    const svc = makeServiceWithSub(sub);
    const current: any = await svc.getCurrentSubscription(170);
    const yourPlan: any = buildSubscriptionEntry(sub, now);

    expect(current.paymentStatus).toBe('PAID');
    expect(yourPlan.paymentStatus).toBe('PAID');
    expect(current.totalAmount).toBe(5899);
    expect(yourPlan.totalAmount).toBe(5899);
    expect(current.paidAmount).toBe(5899);
    expect(yourPlan.paidAmount).toBe(5899);
    expect(current.pendingAmount).toBe(0);
    expect(yourPlan.balanceAmount).toBe(0);
    expect(current.orderId).toBe('POS-2026-69764353');
    expect(current.purchaseSource).toBe('POS');
  });

  it('matches Your Plans for POS partial payment', async () => {
    const now = new Date();
    const end = new Date(now.getTime() + 30 * 86400000);
    const sub = {
      id: 78,
      customerId: 170,
      planId: 4,
      plan: basePlan,
      status: SubscriptionStatus.PENDING,
      billingCycle: SubscriptionBillingCycle.MONTHLY,
      startDate: now,
      endDate: end,
      duration: 1,
      durationUnit: 'MONTH',
      originalAmount: 5899,
      paidAmount: 0,
      customPlanOrders: [],
      installments: [],
      payments: [],
      invoices: [
        {
          id: 902,
          invoiceNo: 'POS-2026-69764354',
          source: 'POS',
          status: 'PARTIALLY_PAID',
          totalAmount: 5899,
          paidAmount: 2949.5,
          balanceAmount: 2949.5,
          nextInstallmentDate: end,
          deletedAt: null,
          payments: [
            { id: 2, amount: 2949.5, refundedAmount: 0, status: 'CONFIRMED', paymentMethod: 'CARD' },
          ],
        },
      ],
    };

    const svc = makeServiceWithSub(sub);
    const current: any = await svc.getCurrentSubscription(170);
    const yourPlan: any = buildSubscriptionEntry(sub, now);

    expect(current.paymentStatus).toBe('PARTIALLY_PAID');
    expect(yourPlan.paymentStatus).toBe('PARTIALLY_PAID');
    expect(current.paidAmount).toBe(2949.5);
    expect(yourPlan.paidAmount).toBe(2949.5);
    expect(current.pendingAmount).toBe(2949.5);
    expect(yourPlan.balanceAmount).toBe(2949.5);
  });

  it('returns REFUNDED when all POS invoice payments are refunded', async () => {
    const now = new Date();
    const end = new Date(now.getTime() + 30 * 86400000);
    const sub = {
      id: 79,
      customerId: 170,
      planId: 4,
      plan: basePlan,
      status: SubscriptionStatus.CANCELED,
      billingCycle: SubscriptionBillingCycle.MONTHLY,
      startDate: now,
      endDate: end,
      customPlanOrders: [],
      installments: [],
      payments: [],
      invoices: [
        {
          id: 903,
          invoiceNo: 'POS-2026-69764355',
          source: 'POS',
          status: 'CANCELLED',
          totalAmount: 5899,
          paidAmount: 0,
          balanceAmount: 5899,
          deletedAt: null,
          payments: [{ id: 3, amount: 5899, refundedAmount: 5899, status: 'REFUNDED' }],
        },
      ],
    };

    const svc = makeServiceWithSub(sub);
    const current: any = await svc.getCurrentSubscription(170);
    expect(current.paymentStatus).toBe('REFUNDED');
    expect(current.paidAmount).toBe(0);
    expect(current.nextPaymentDue).toBeNull();
    expect(current.dueDate).toBeNull();
  });

  it('hides dueDate and nextPaymentDue when subscription is PAID (does not expose endDate)', async () => {
    const start = new Date('2026-12-18T00:00:00.000Z');
    const end = new Date('2027-01-18T00:00:00.000Z');
    const sub = {
      id: 80,
      customerId: 170,
      planId: 4,
      plan: basePlan,
      status: SubscriptionStatus.ACTIVE,
      billingCycle: SubscriptionBillingCycle.MONTHLY,
      startDate: start,
      endDate: end,
      duration: 1,
      customPlanOrders: [],
      installments: [],
      payments: [],
      invoices: [
        {
          id: 904,
          invoiceNo: 'POS-2026-69764356',
          source: 'POS',
          status: 'PAID',
          totalAmount: 5899,
          paidAmount: 5899,
          balanceAmount: 0,
          nextBillingDate: end,
          deletedAt: null,
          payments: [{ id: 4, amount: 5899, refundedAmount: 0, status: 'CONFIRMED' }],
        },
      ],
    };

    const svc = makeServiceWithSub(sub);
    const current: any = await svc.getCurrentSubscription(170);
    expect(current.paymentStatus).toBe('PAID');
    expect(current.dueDate).toBeNull();
    expect(current.nextPaymentDue).toBeNull();
  });

  it('computes 15-day Next Payment Date for a 1-month plan with outstanding balance (18 Dec -> 02 Jan)', async () => {
    const start = new Date('2026-12-18T00:00:00.000Z');
    const end = new Date('2027-01-18T00:00:00.000Z');
    const sub = {
      id: 81,
      customerId: 170,
      planId: 4,
      plan: basePlan,
      status: SubscriptionStatus.PENDING,
      billingCycle: SubscriptionBillingCycle.MONTHLY,
      startDate: start,
      endDate: end,
      duration: 1,
      originalAmount: 5899,
      discountAmount: 0,
      paidAmount: 0,
      customPlanOrders: [],
      installments: [],
      payments: [],
      invoices: [],
    };

    const svc = makeServiceWithSub(sub);
    const current: any = await svc.getCurrentSubscription(170);
    expect(current.paymentStatus).toBe('PENDING');
    expect(current.nextPaymentDue).toBe('2027-01-02T00:00:00.000Z');
    expect(current.dueDate).toBe('2027-01-02T00:00:00.000Z');
  });

  it('marks paymentStatus OVERDUE when unpaid installment dueDate is in the past', async () => {
    const start = new Date('2026-11-01T00:00:00.000Z');
    const pastDue = new Date('2026-11-16T00:00:00.000Z');
    const end = new Date('2027-02-01T00:00:00.000Z');
    const sub = {
      id: 82,
      customerId: 170,
      planId: 4,
      plan: basePlan,
      status: SubscriptionStatus.ACTIVE,
      billingCycle: SubscriptionBillingCycle.QUARTERLY,
      startDate: start,
      endDate: end,
      duration: 3,
      customPlanOrders: [],
      payments: [],
      invoices: [],
      installments: [
        { installmentNumber: 1, status: 'PAID', totalAmount: 2949.5, dueDate: start },
        { installmentNumber: 2, status: 'DUE', totalAmount: 2949.5, dueDate: pastDue },
      ],
    };

    const svc = makeServiceWithSub(sub);
    const current: any = await svc.getCurrentSubscription(170);
    expect(current.paymentStatus).toBe('OVERDUE');
    expect(current.nextPaymentDue).toBe(pastDue.toISOString());
  });

  it('does not turn Basic POS/App subscription into MY CUSTOM PLAN when an unrelated CustomPlanOrder exists', async () => {
    const start = new Date('2026-12-10T00:00:00Z');
    const end = new Date('2027-01-10T00:00:00Z');
    const sub = {
      id: 83,
      customerId: 170,
      planId: 2,
      plan: { id: 2, name: 'Basic', code: 'BASIC', monthlyPrice: 11799, yearlyPrice: 117990, features: [] },
      status: SubscriptionStatus.PENDING,
      billingCycle: SubscriptionBillingCycle.MONTHLY,
      startDate: start,
      endDate: end,
      duration: 1,
      customPlanOrders: [],
      customPrice: null,
      customFeatures: null,
      payments: [],
      installments: [],
      invoices: [
        {
          id: 500,
          source: 'POS',
          status: 'PENDING',
          invoiceNo: 'POS-2026-83',
          totalAmount: 11799,
          paidAmount: 0,
          balanceAmount: 11799,
          payments: [],
        },
      ],
    };

    const svc = makeServiceWithSub(sub);
    const current: any = await svc.getCurrentSubscription(170);
    expect(current.planName).toBe('Basic');
    expect(current.planType).toBe('DEFAULT');
    expect(current.isCustomized).toBe(false);
    expect(current.totalAmount).toBe(11799);
  });
});
