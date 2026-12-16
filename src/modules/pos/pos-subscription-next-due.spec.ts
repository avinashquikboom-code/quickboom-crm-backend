import { InvoiceStatus, SubscriptionBillingCycle, SubscriptionStatus } from '@prisma/client';
import { syncPosInvoiceRefund, syncPosPlanPurchase } from '../subscription/pos-plan-sync.util';
import { FinancialMetricsService } from '../invoice/financial-metrics.service';
import { PosBillingService } from './pos-billing.service';

describe('POS Subscription Next Payment Due & Amount', () => {
  const superUser = { id: 1, role: 'SUPER_ADMIN', firstName: 'Super', lastName: 'Admin' };

  function makeSyncDb() {
    let updatedInvoice: any = null;
    let createdSub: any = null;
    const db: any = {
      customer: {
        findUnique: jest.fn().mockResolvedValue({ id: 50, deletedAt: null, isActive: true }),
      },
      plan: {
        findFirst: jest.fn().mockResolvedValue({
          id: 3,
          name: 'Growth Plan',
          monthlyPrice: 1000,
          quarterlyPrice: 2700,
          yearlyPrice: 10000,
        }),
      },
      customerSubscription: {
        create: jest.fn(async ({ data }) => {
          createdSub = { id: 90, ...data, plan: { id: 3, name: 'Growth Plan', monthlyPrice: 1000 } };
          return createdSub;
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        update: jest.fn().mockResolvedValue({}),
      },
      invoice: {
        update: jest.fn(async ({ data }) => {
          updatedInvoice = data;
          return data;
        }),
      },
      paymentHistory: { create: jest.fn().mockResolvedValue({ id: 1 }) },
      invoicePayment: { update: jest.fn().mockResolvedValue({}) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      getUpdatedInvoice: () => updatedInvoice,
      getCreatedSub: () => createdSub,
    };
    return db;
  }

  it.each([
    ['MONTHLY', 1],
    ['QUARTERLY', 3],
    ['HALF_YEARLY', 6],
    ['YEARLY', 12],
  ])('sets nextBillingDate & nextBillingAmount for %s POS recurring subscription', async (cycle, months) => {
    const db = makeSyncDb();
    const res = await syncPosPlanPurchase(db, {
      invoice: {
        id: 10,
        invoiceNo: 'POS-2026-10',
        customerId: 50,
        status: InvoiceStatus.PAID,
        totalAmount: 1180,
        taxAmount: 180,
        balanceAmount: 0,
      },
      legs: [{ id: 1, amount: 1180, paymentMethod: 'UPI', status: 'CONFIRMED' }],
      item: { planId: 3, cycle, startDate: '2026-01-15', autoRenew: true },
      itemBase: 1000,
      itemDiscount: 0,
    });

    const sub = db.getCreatedSub();
    const invPatch = db.getUpdatedInvoice();
    expect(res.activated).toBe(true);
    expect(sub.autoRenew).toBe(true);
    expect(sub.duration).toBe(months);
    expect(invPatch.billingCycle).toBe(cycle);
    expect(invPatch.nextBillingDate).toEqual(sub.endDate);
    expect(invPatch.nextBillingAmount).toBe(1180);
    expect(invPatch.nextInstallmentDate).toBeNull();
  });

  it('sets nextInstallmentDate & nextInstallmentAmount for partial POS payment', async () => {
    const db = makeSyncDb();
    await syncPosPlanPurchase(db, {
      invoice: {
        id: 11,
        invoiceNo: 'POS-2026-11',
        customerId: 50,
        status: InvoiceStatus.PARTIALLY_PAID,
        totalAmount: 1180,
        taxAmount: 180,
        balanceAmount: 580,
      },
      legs: [{ id: 2, amount: 600, paymentMethod: 'CASH', status: 'CONFIRMED' }],
      item: { planId: 3, cycle: 'MONTHLY', startDate: '2026-01-15', nextInstallmentDate: '2026-02-01' },
      itemBase: 1000,
      itemDiscount: 0,
    });

    const invPatch = db.getUpdatedInvoice();
    expect(invPatch.nextInstallmentAmount).toBe(580);
    expect(invPatch.nextInstallmentDate).toBeInstanceOf(Date);
    expect(invPatch.nextInstallmentDate.toISOString().slice(0, 10)).toBe('2026-02-01');
  });

  it('returns null nextBillingDate/Amount for one-time or cancelled invoices in FinancialMetricsService', () => {
    const fm = new FinancialMetricsService({} as any);

    const oneTime = fm.computeAuthoritativeInvoice({
      totalAmount: 500,
      paidAmount: 500,
      balanceAmount: 0,
      status: InvoiceStatus.PAID,
      billingCycle: 'ONE_TIME',
      issueDate: new Date('2026-01-15'),
      dueDate: new Date('2026-01-15'),
      payments: [{ amount: 500, status: 'CONFIRMED', paymentMode: 'OFFLINE', paymentMethod: 'CASH' }],
    });
    expect(oneTime.nextBillingDate).toBeNull();
    expect(oneTime.nextBillingAmount).toBeNull();

    const cancelled = fm.computeAuthoritativeInvoice({
      totalAmount: 1000,
      paidAmount: 1000,
      balanceAmount: 0,
      status: InvoiceStatus.CANCELLED,
      billingCycle: 'MONTHLY',
      nextBillingDate: new Date('2026-02-15'),
      nextBillingAmount: 1000,
      issueDate: new Date('2026-01-15'),
      dueDate: new Date('2026-01-15'),
      subscription: { status: SubscriptionStatus.CANCELED, autoRenew: false, billingCycle: SubscriptionBillingCycle.MONTHLY },
      payments: [],
    });
    expect(cancelled.nextBillingDate).toBeNull();
    expect(cancelled.nextBillingAmount).toBeNull();
  });

  it('clears nextBillingDate & nextInstallmentDate on refund', async () => {
    const db: any = {
      invoice: { update: jest.fn().mockResolvedValue({}) },
      customerSubscription: { update: jest.fn().mockResolvedValue({}) },
      invoicePayment: { findMany: jest.fn().mockResolvedValue([]) },
    };
    await syncPosInvoiceRefund(db, 10, 90);
    expect(db.invoice.update).toHaveBeenCalledWith({
      where: { id: 10 },
      data: {
        nextBillingDate: null,
        nextBillingAmount: null,
        nextInstallmentDate: null,
        nextInstallmentAmount: null,
      },
    });
  });

  it('reconciles existing POS subscription invoices missing nextBillingDate without inventing dates for cancelled/one-time', async () => {
    const updates: any[] = [];
    const prisma: any = {
      invoice: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 1,
            source: 'POS',
            status: InvoiceStatus.PAID,
            totalAmount: 1000,
            paidAmount: 1000,
            balanceAmount: 0,
            billingCycle: null,
            nextBillingDate: null,
            issueDate: new Date('2026-01-10'),
            subscription: {
              id: 5,
              status: SubscriptionStatus.ACTIVE,
              autoRenew: true,
              billingCycle: SubscriptionBillingCycle.QUARTERLY,
              startDate: new Date('2026-01-10'),
              endDate: new Date('2026-04-10'),
            },
            items: [{ planId: 3 }],
          },
          {
            id: 2,
            source: 'POS',
            status: InvoiceStatus.PAID,
            totalAmount: 500,
            paidAmount: 500,
            balanceAmount: 0,
            billingCycle: 'ONE_TIME',
            nextBillingDate: null,
            issueDate: new Date('2026-01-10'),
            subscription: null,
            items: [{ productId: 9 }],
          },
        ]),
        update: jest.fn(async (args) => {
          updates.push(args);
          return args;
        }),
      },
    };

    const svc = new PosBillingService(prisma);
    const res = await svc.reconcilePosSubscriptionInvoices(superUser);
    expect(res).toEqual({ scanned: 2, updatedCount: 1 });
    expect(updates[0]).toEqual({
      where: { id: 1 },
      data: {
        billingCycle: 'QUARTERLY',
        nextBillingDate: new Date('2026-04-10'),
        nextBillingAmount: 1000,
      },
    });
  });
});
