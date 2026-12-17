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
    const scheduleDeleteMany = jest.fn().mockResolvedValue({ count: 3 });
    const auditCreate = jest.fn().mockResolvedValue({});

    const tx: any = {
      work: {
        findMany: jest.fn().mockResolvedValue([{ id: 901 }]),
        deleteMany: workDeleteMany,
      },
      workTask: { deleteMany: workTaskDeleteMany },
      customerCalendarScheduleLog: { deleteMany: logDeleteMany },
      subscriptionInstallment: { deleteMany: instDeleteMany },
      monthlySchedule: { deleteMany: scheduleDeleteMany },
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
    expect(logDeleteMany).toHaveBeenCalledWith({ where: { subscriptionId: { in: [55] } } });
    expect(instDeleteMany).toHaveBeenCalledWith({ where: { subscriptionId: { in: [55] } } });
    expect(subDelete).toHaveBeenCalledWith({ where: { id: 55 } });
    expect(res).toMatchObject({ deletedScheduleCount: 3 });
    // only unstarted staff schedules go; started/completed history stays
    expect(scheduleDeleteMany).toHaveBeenCalledWith({
      where: {
        subscriptionId: { in: [55] },
        status: { in: ['PLANNED', 'CANCELLED', 'OVERDUE'] },
      },
    });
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

  describe('bulkDeleteCustomerSubscriptions', () => {
    const buildBulk = (overrides: any = {}) => {
      const tx: any = {
        work: { findMany: jest.fn().mockResolvedValue([]), deleteMany: jest.fn() },
        monthlySchedule: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
        customerCalendarScheduleLog: { deleteMany: jest.fn() },
        subscriptionInstallment: { deleteMany: jest.fn() },
        auditLog: { create: jest.fn().mockResolvedValue({}) },
        customerSubscription: { deleteMany: jest.fn().mockResolvedValue({ count: 2 }), updateMany: jest.fn() },
      };
      const prisma: any = {
        customerSubscription: {
          findMany: jest.fn().mockResolvedValue([
            { id: 1, customerId: 170, planId: 4, plan: { name: 'Spark' }, payments: [], invoices: [] },
            { id: 2, customerId: 170, planId: 5, plan: { name: 'Grow' }, payments: [], invoices: [] },
          ]),
        },
        appStoreTransaction: { findFirst: jest.fn().mockResolvedValue(null) },
        $transaction: jest.fn(async (cb: any) => cb(tx)),
        ...overrides,
      };
      return { tx, prisma };
    };

    it('permanently deletes (not soft-deletes) every selected subscription in one transaction', async () => {
      const { tx, prisma } = buildBulk();
      const res = await makeService(prisma).bulkDeleteCustomerSubscriptions([1, 2], {
        id: 1,
        name: 'Super Admin',
        role: 'SUPER_ADMIN',
      });
      expect(res).toMatchObject({ success: true, deletedCount: 2, deletedIds: [1, 2] });
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(tx.customerSubscription.deleteMany).toHaveBeenCalledWith({ where: { id: { in: [1, 2] } } });
      // a soft delete would leave the row (and the Customer App entry) behind
      expect(tx.customerSubscription.updateMany).not.toHaveBeenCalled();
      expect(tx.monthlySchedule.deleteMany).toHaveBeenCalled();
      expect(tx.auditLog.create).toHaveBeenCalledTimes(2);
    });

    it('rejects the whole batch when one subscription belongs to another tenant', async () => {
      const { tx, prisma } = buildBulk();
      await expect(
        makeService(prisma).bulkDeleteCustomerSubscriptions([1, 2], {
          id: 9,
          customerId: 999,
          role: 'CUSTOMER_ADMIN',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(tx.customerSubscription.deleteMany).not.toHaveBeenCalled();
    });

    it('blocks the batch when any subscription is linked to an App Store receipt', async () => {
      const { tx, prisma } = buildBulk();
      prisma.customerSubscription.findMany.mockResolvedValue([
        { id: 1, customerId: 170, planId: 4, plan: { name: 'Spark' }, payments: [{ id: 7 }], invoices: [] },
      ]);
      prisma.appStoreTransaction.findFirst.mockResolvedValue({ transactionId: 'IAP-1' });
      await expect(
        makeService(prisma).bulkDeleteCustomerSubscriptions([1], { id: 1, role: 'SUPER_ADMIN' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(tx.customerSubscription.deleteMany).not.toHaveBeenCalled();
    });
  });
});
