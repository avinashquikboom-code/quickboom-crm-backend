import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { SubscriptionService } from './subscription.service';

describe('SubscriptionService.deleteCustomerSubscription', () => {
  const makeService = (prisma: any) =>
    new SubscriptionService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

  it('permanently deletes subscription, unstarted calendar works, schedule logs, and installments while preserving invoices & audit log', async () => {
    const workTaskDeleteMany = jest.fn().mockResolvedValue({ count: 2 });
    const workDeleteMany = jest.fn().mockResolvedValue({ count: 1 });
    const logDeleteMany = jest.fn().mockResolvedValue({ count: 1 });
    const instDeleteMany = jest.fn().mockResolvedValue({ count: 1 });
    const subDelete = jest.fn().mockResolvedValue({ id: 55 });
    const auditCreate = jest.fn().mockResolvedValue({});

    const tx: any = {
      work: {
        findMany: jest.fn().mockResolvedValue([{ id: 901 }]),
        deleteMany: workDeleteMany,
      },
      workTask: { deleteMany: workTaskDeleteMany },
      customerCalendarScheduleLog: { deleteMany: logDeleteMany },
      subscriptionInstallment: { deleteMany: instDeleteMany },
      auditLog: { create: auditCreate },
      customerSubscription: { delete: subDelete },
    };

    const prisma: any = {
      customerSubscription: {
        findFirst: jest.fn().mockResolvedValue({
          id: 55,
          customerId: 170,
          planId: 4,
          billingCycle: 'MONTHLY',
          startDate: new Date('2026-12-18'),
          endDate: new Date('2027-01-18'),
          plan: { id: 4, name: 'Spark' },
          payments: [{ id: 12, status: 'SUCCESS', totalAmount: 5899 }],
          invoices: [{ id: 1, invoiceNo: 'POS-2026-100', status: 'PAID', source: 'POS' }],
        }),
      },
      appStoreTransaction: { findFirst: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };

    const svc = makeService(prisma);
    const res = await svc.deleteCustomerSubscription(55, {
      id: 1,
      name: 'Super Admin',
      role: 'SUPER_ADMIN',
    });

    expect(res).toMatchObject({
      success: true,
      deleted: true,
      subscriptionId: 55,
      deletedWorkCount: 1,
    });
    expect(workTaskDeleteMany).toHaveBeenCalledWith({ where: { workId: { in: [901] } } });
    expect(workDeleteMany).toHaveBeenCalledWith({ where: { id: { in: [901] } } });
    expect(logDeleteMany).toHaveBeenCalledWith({ where: { subscriptionId: 55 } });
    expect(instDeleteMany).toHaveBeenCalledWith({ where: { subscriptionId: 55 } });
    expect(subDelete).toHaveBeenCalledWith({ where: { id: 55 } });
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'DELETE_SUBSCRIPTION_PERMANENT',
          customerId: 170,
          entityId: '55',
        }),
      }),
    );
  });

  it('blocks deletion for non-admin users', async () => {
    const svc = makeService({} as any);
    await expect(
      svc.deleteCustomerSubscription(55, { id: 2, customerId: 170, role: 'EMPLOYEE' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('blocks permanent deletion when linked to an App Store IAP transaction', async () => {
    const prisma: any = {
      customerSubscription: {
        findFirst: jest.fn().mockResolvedValue({
          id: 56,
          customerId: 170,
          planId: 4,
          plan: { name: 'Spark' },
          payments: [{ id: 99, status: 'SUCCESS', totalAmount: 5899 }],
          invoices: [],
        }),
      },
      appStoreTransaction: {
        findFirst: jest.fn().mockResolvedValue({ transactionId: 'IAP-999' }),
      },
    };
    const svc = makeService(prisma);
    await expect(
      svc.deleteCustomerSubscription(56, { id: 1, role: 'SUPER_ADMIN' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
