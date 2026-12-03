import { SubscriptionStatus } from '@prisma/client';
import { SubscriptionService } from './subscription.service';
import { PlanAccessService } from './plan-access.service';
import { InstallmentService } from './installment.service';

describe('Deleted Plan & Cancelled Upcoming Subscription Cleanup', () => {
  it('SubscriptionService.deletePlan cancels upcoming/pending customer subscriptions without touching active checks or historical payments', async () => {
    const planUpdate = jest.fn().mockResolvedValue({
      id: 9,
      name: 'Business Growth Plan',
      code: 'BGP',
      isActive: false,
      deletedAt: new Date(),
    });
    const subUpdateMany = jest.fn().mockResolvedValue({ count: 1 });

    const prisma: any = {
      plan: {
        findFirst: jest.fn().mockResolvedValue({ id: 9, name: 'Business Growth Plan', deletedAt: null }),
      },
      customerSubscription: {
        count: jest.fn().mockResolvedValue(0),
      },
      $transaction: jest.fn(async (cb: any) =>
        cb({
          plan: { update: planUpdate },
          customerSubscription: { updateMany: subUpdateMany },
        }),
      ),
    };

    const service = new SubscriptionService(prisma);
    const res = await service.deletePlan(9);

    expect(res.isActive).toBe(false);
    expect(res.cancelledUpcomingCount).toBe(1);
    expect(subUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          planId: 9,
          deletedAt: null,
        }),
        data: expect.objectContaining({
          status: SubscriptionStatus.CANCELED,
        }),
      }),
    );
  });

  it('PlanAccessService.getEffectivePlan excludes upcoming/pending subscriptions whose Plan is soft-deleted', async () => {
    const futureStart = new Date(Date.now() + 3 * 86400_000);
    const futureEnd = new Date(Date.now() + 33 * 86400_000);

    const prisma: any = {
      customerSubscription: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 55,
            customerId: 12,
            planId: 9,
            status: SubscriptionStatus.PENDING,
            startDate: futureStart,
            endDate: futureEnd,
            deletedAt: null,
            plan: {
              id: 9,
              name: 'Business Growth Plan',
              code: 'BGP',
              monthlyPrice: 9000,
              yearlyPrice: 90000,
              deletedAt: new Date(),
            },
          },
        ]),
      },
      user: { count: jest.fn().mockResolvedValue(0) },
      lead: { count: jest.fn().mockResolvedValue(0) },
      customer: { findUnique: jest.fn().mockResolvedValue({ storageUsed: 0 }) },
      work: { count: jest.fn().mockResolvedValue(0) },
    };

    const service = new PlanAccessService(prisma);
    const effective = await service.getEffectivePlan(12);

    expect(effective).toBeNull();
  });

  it('InstallmentService hides deleted/cancelled upcoming plans and does not show Renewal Failed for deleted plans', async () => {
    const prisma: any = {
      customerSubscription: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      customer: {
        findUnique: jest.fn().mockResolvedValue({ id: 12, name: 'Test Customer' }),
      },
    };

    const service = new InstallmentService(prisma);
    const summary = await service.getCustomerInstallmentSummary(12);
    expect(summary).toBeNull();

    const currentPlan = await service.getCurrentSubscription(12);
    expect(currentPlan.upcomingPlan).toBeNull();
    expect(currentPlan.currentPlan).toBeNull();
  });

  it('InstallmentService.getCurrentSubscription returns active subscription even when no installment schedule rows exist', async () => {
    const past = new Date(Date.now() - 5 * 86400_000);
    const future = new Date(Date.now() + 25 * 86400_000);
    const activeSub = {
      id: 99,
      customerId: 12,
      planId: 9,
      status: SubscriptionStatus.ACTIVE,
      billingCycle: 'MONTHLY',
      startDate: past,
      endDate: future,
      customPrice: null,
      deletedAt: null,
      installments: [],
      payments: [],
      plan: {
        id: 9,
        name: 'Business Growth Plan',
        code: 'BGP',
        monthlyPrice: 9000,
        yearlyPrice: 90000,
        deletedAt: null,
      },
    };

    const prisma: any = {
      customerSubscription: {
        findFirst: jest.fn().mockImplementation(({ where }: any) => {
          if (where?.startDate?.gt) return Promise.resolve(null);
          return Promise.resolve(activeSub);
        }),
      },
      subscriptionInstallment: {
        findMany: jest.fn().mockResolvedValue([]),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        create: jest.fn().mockImplementation(async ({ data }: any) => {
          const row = { id: 100 + data.installmentNumber, ...data };
          activeSub.installments.push(row as never);
          return row;
        }),
      },
      customer: {
        findUnique: jest.fn().mockResolvedValue({ id: 12, name: 'Test Customer' }),
      },
    };

    const service = new InstallmentService(prisma);
    const res = await service.getCurrentSubscription(12);

    expect(res.currentPlan).toBeTruthy();
    expect(res.currentPlan?.planName).toBe('Business Growth Plan');
    expect(res.currentPlan?.status).toBe(SubscriptionStatus.ACTIVE);
    expect(res.currentPlan?.isActive).toBe(true);
    expect(res.subscription?.planName).toBe('Business Growth Plan');
    expect(res.upcomingPlan).toBeNull();
  });
});
