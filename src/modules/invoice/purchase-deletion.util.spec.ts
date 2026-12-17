import { BadRequestException } from '@nestjs/common';
import { hardDeletePurchasesGlobal } from './purchase-deletion.util';

describe('hardDeletePurchasesGlobal', () => {
  it('permanently deletes invoice, exclusive PaymentHistory, orphaned subscription, installments, and unstarted work while preserving AuditLog snapshot', async () => {
    const invoiceDeleteMany = jest.fn().mockResolvedValue({ count: 1 });
    const phDeleteMany = jest.fn().mockResolvedValue({ count: 1 });
    const subDeleteMany = jest.fn().mockResolvedValue({ count: 1 });
    const instDeleteMany = jest.fn().mockResolvedValue({ count: 2 });
    const workTaskDeleteMany = jest.fn().mockResolvedValue({ count: 3 });
    const workDeleteMany = jest.fn().mockResolvedValue({ count: 1 });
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
              subTotal: 5000,
              taxAmount: 899,
              discount: 0,
              totalAmount: 5899,
              paidAmount: 5899,
              balanceAmount: 0,
              paymentMode: 'UPI',
              customer: { id: 170, name: 'Test Customer', companyName: 'Test Co' },
              payments: [{ id: 1, amount: 5899, paymentHistoryId: 300 }],
              salesReturns: [],
            },
          ])
          .mockResolvedValueOnce([]), // no other invoice references sub 77
        deleteMany: invoiceDeleteMany,
      },
      paymentHistory: {
        findMany: jest.fn().mockResolvedValue([{ id: 300 }]),
        deleteMany: phDeleteMany,
      },
      appStoreTransaction: { findFirst: jest.fn().mockResolvedValue(null) },
      invoicePayment: { findMany: jest.fn().mockResolvedValue([]) },
      customerSubscription: { deleteMany: subDeleteMany },
      subscriptionInstallment: { deleteMany: instDeleteMany },
      customerCalendarScheduleLog: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
      customPlanOrder: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      work: {
        findMany: jest.fn().mockResolvedValue([{ id: 501 }]),
        deleteMany: workDeleteMany,
      },
      workTask: { deleteMany: workTaskDeleteMany },
      auditLog: { create: auditCreate },
    };

    const prisma: any = {
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };

    const result = await hardDeletePurchasesGlobal(
      prisma,
      [10],
      { id: 1, name: 'Super Admin', email: 'admin@qb.com' },
      { module: 'POS', reason: 'Duplicate test purchase' },
    );

    expect(result).toEqual({
      deletedCount: 1,
      deletedIds: [10],
      deletedSubscriptionIds: [77],
      deletedWorkCount: 1,
      deletedPaymentHistoryCount: 1,
    });

    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'PURCHASE_HARD_DELETED',
          customerId: 170,
          entityId: '10',
          details: expect.objectContaining({
            invoiceNo: 'POS-2026-100',
            customerName: 'Test Co',
            totalAmount: 5899,
          }),
        }),
      }),
    );

    expect(invoiceDeleteMany).toHaveBeenCalledWith({ where: { id: { in: [10] } } });
    expect(phDeleteMany).toHaveBeenCalledWith({ where: { id: { in: [300] } } });
    expect(subDeleteMany).toHaveBeenCalledWith({ where: { id: { in: [77] } } });
    expect(workTaskDeleteMany).toHaveBeenCalledWith({ where: { workId: { in: [501] } } });
    expect(workDeleteMany).toHaveBeenCalledWith({ where: { id: { in: [501] } } });
  });

  it('preserves shared PaymentHistory and shared subscription referenced by another invoice', async () => {
    const subDeleteMany = jest.fn();
    const phDeleteMany = jest.fn();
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
              paidAmount: 1000,
              balanceAmount: 0,
              payments: [{ id: 2, amount: 1000, paymentHistoryId: 400 }],
            },
          ])
          .mockResolvedValueOnce([{ subscriptionId: 88 }]), // still referenced by another invoice
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      paymentHistory: {
        findMany: jest.fn().mockResolvedValue([{ id: 400 }]),
        deleteMany: phDeleteMany,
      },
      appStoreTransaction: { findFirst: jest.fn().mockResolvedValue(null) },
      invoicePayment: {
        findMany: jest.fn().mockResolvedValue([{ paymentHistoryId: 400 }]), // shared!
      },
      customerSubscription: { deleteMany: subDeleteMany },
      subscriptionInstallment: { deleteMany: jest.fn() },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };

    const prisma: any = { $transaction: jest.fn(async (cb: any) => cb(tx)) };
    const res = await hardDeletePurchasesGlobal(prisma, [11], { id: 1 });

    expect(res.deletedCount).toBe(1);
    expect(res.deletedSubscriptionIds).toEqual([]);
    expect(res.deletedPaymentHistoryCount).toBe(0);
    expect(subDeleteMany).not.toHaveBeenCalled();
    expect(phDeleteMany).not.toHaveBeenCalled();
  });

  it('blocks permanent deletion when linked to an AppStoreTransaction', async () => {
    const tx: any = {
      invoice: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([
            {
              id: 12,
              invoiceNo: 'INV-IAP-1',
              customerId: 170,
              subscriptionId: null,
              payments: [{ id: 3, paymentHistoryId: 500 }],
            },
          ]),
      },
      paymentHistory: { findMany: jest.fn().mockResolvedValue([{ id: 500 }]) },
      appStoreTransaction: {
        findFirst: jest.fn().mockResolvedValue({ id: 1, transactionId: 'TXN-APPLE-1' }),
      },
    };
    const prisma: any = { $transaction: jest.fn(async (cb: any) => cb(tx)) };

    await expect(hardDeletePurchasesGlobal(prisma, [12], { id: 1 })).rejects.toThrow(
      BadRequestException,
    );
  });
});
