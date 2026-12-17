import { InvoiceStatus, SubscriptionStatus, WorkStatus } from '@prisma/client';
import { softDeletePurchasesGlobal } from './purchase-deletion.util';

describe('softDeletePurchasesGlobal', () => {
  it('cancels invoice, linked subscription, installments, work, and PaymentHistory while preserving InvoicePayment audit rows', async () => {
    const invoiceUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
    const paymentHistoryUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
    const subUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
    const instUpdateMany = jest.fn().mockResolvedValue({ count: 2 });
    const workFindMany = jest.fn().mockResolvedValue([{ id: 501 }]);
    const workUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
    const workTaskUpdateMany = jest.fn().mockResolvedValue({ count: 3 });
    const auditCreate = jest.fn().mockResolvedValue({});

    const tx: any = {
      invoice: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([
            {
              id: 10,
              invoiceNo: 'POS-2026-100',
              customerId: 170,
              subscriptionId: 77,
              totalAmount: 5899,
              paidAmount: 5899,
              balanceAmount: 0,
              payments: [{ id: 1, paymentHistoryId: 300 }],
            },
          ])
          // remaining active invoices referencing sub 77 -> none
          .mockResolvedValueOnce([]),
        updateMany: invoiceUpdateMany,
      },
      paymentHistory: { updateMany: paymentHistoryUpdateMany },
      customerSubscription: { updateMany: subUpdateMany },
      subscriptionInstallment: { updateMany: instUpdateMany },
      work: { findMany: workFindMany, updateMany: workUpdateMany },
      workTask: { updateMany: workTaskUpdateMany },
      auditLog: { create: auditCreate },
    };

    const prisma: any = {
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };

    const result = await softDeletePurchasesGlobal(
      prisma,
      [10],
      { id: 1, name: 'Super Admin', email: 'admin@qb.com' },
      { module: 'POS', reason: 'Duplicate test purchase' },
    );

    expect(result).toEqual({
      deletedCount: 1,
      deletedIds: [10],
      cancelledSubscriptionIds: [77],
      cancelledWorkCount: 1,
    });

    expect(invoiceUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: [10] }, deletedAt: null },
        data: expect.objectContaining({
          status: InvoiceStatus.CANCELLED,
          orderStatus: 'CANCELLED',
          nextBillingDate: null,
          nextInstallmentDate: null,
        }),
      }),
    );

    expect(paymentHistoryUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ deletedAt: null }),
        data: expect.objectContaining({ deletedAt: expect.any(Date) }),
      }),
    );

    expect(subUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: [77] }, deletedAt: null },
        data: expect.objectContaining({
          status: SubscriptionStatus.CANCELED,
          autoRenew: false,
        }),
      }),
    );

    expect(instUpdateMany).toHaveBeenCalled();
    expect(workUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { status: WorkStatus.CANCELLED },
      }),
    );
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'PURCHASE_DELETED',
          customerId: 170,
          entityId: '10',
        }),
      }),
    );
  });

  it('does not cancel subscription if another active invoice still references it', async () => {
    const subUpdateMany = jest.fn();
    const tx: any = {
      invoice: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([
            {
              id: 11,
              invoiceNo: 'POS-2026-101',
              customerId: 170,
              subscriptionId: 88,
              totalAmount: 1000,
              paidAmount: 0,
              balanceAmount: 1000,
              payments: [],
            },
          ])
          // Another active invoice still references subscription 88
          .mockResolvedValueOnce([{ subscriptionId: 88 }]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      paymentHistory: { updateMany: jest.fn() },
      customerSubscription: { updateMany: subUpdateMany },
      subscriptionInstallment: { updateMany: jest.fn() },
      work: { findMany: jest.fn().mockResolvedValue([]) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };

    const prisma: any = { $transaction: jest.fn(async (cb: any) => cb(tx)) };
    const res = await softDeletePurchasesGlobal(prisma, [11], { id: 1 });

    expect(res.deletedCount).toBe(1);
    expect(res.cancelledSubscriptionIds).toEqual([]);
    expect(subUpdateMany).not.toHaveBeenCalled();
  });
});
