import { LeadService } from './lead.service';
import { PlanAccessService } from '../subscription/plan-access.service';
import { InstallmentService } from '../subscription/installment.service';

describe('WON Lead -> Telecaller Proposal Plan Sync', () => {
  const makeLeadService = (mockPrisma: any) =>
    new LeadService(
      {} as any,
      mockPrisma,
      {} as any,
    );

  describe('assignProposedPlanToConvertedCustomer', () => {
    it('assigns exact proposed plan as PENDING subscription and marks SENT proposal as ACCEPTED', async () => {
      const createdSubs: any[] = [];
      const mockPrisma: any = {
        customerSubscription: {
          findFirst: jest
            .fn()
            .mockResolvedValueOnce(null) // no existing ACTIVE
            .mockResolvedValueOnce(null), // no existing for proposal
          create: jest.fn(async ({ data }) => {
            const sub = { id: 701, ...data };
            createdSubs.push(sub);
            return sub;
          }),
        },
        leadPlanProposal: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 55,
              version: 1,
              leadId: 101,
              planId: 3,
              status: 'SENT',
              planPrice: 14999,
              discount: 1000,
              customConfig: { billingCycle: 'YEARLY' },
            },
          ]),
          update: jest.fn().mockResolvedValue({ id: 55, status: 'ACCEPTED' }),
        },
        plan: {
          findUnique: jest.fn().mockResolvedValue({
            id: 3,
            name: 'Enterprise Plan',
            code: 'ENTERPRISE',
            monthlyPrice: 1999,
            yearlyPrice: 14999,
            isActive: true,
          }),
        },
        $transaction: jest.fn(async (fn: any) => fn(mockPrisma)),
      };

      const service = makeLeadService(mockPrisma);
      const result = await service.assignProposedPlanToConvertedCustomer(101, 501);

      expect(result).toMatchObject({
        status: 'ASSIGNED',
        subscriptionId: 701,
        proposalId: 55,
        planId: 3,
        planCode: 'ENTERPRISE',
        planName: 'Enterprise Plan',
        billingCycle: 'ANNUAL',
        totalAmount: 13999,
        subscriptionStatus: 'PENDING',
      });
      expect(createdSubs).toHaveLength(1);
      expect(createdSubs[0]).toMatchObject({
        customerId: 501,
        planId: 3,
        proposalId: 55,
        status: 'PENDING',
        billingCycle: 'ANNUAL',
        originalAmount: 14999,
        discountAmount: 1000,
        paidAmount: 0,
      });
      expect(mockPrisma.leadPlanProposal.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 55 },
          data: expect.objectContaining({ status: 'ACCEPTED' }),
        }),
      );
    });

    it('is idempotent when WON conversion runs again for the same proposal', async () => {
      const mockPrisma: any = {
        customerSubscription: {
          findFirst: jest
            .fn()
            .mockResolvedValueOnce(null) // no existing ACTIVE
            .mockResolvedValueOnce({
              id: 701,
              customerId: 501,
              planId: 3,
              proposalId: 55,
              status: 'PENDING',
              billingCycle: 'ANNUAL',
              originalAmount: 14999,
              customPrice: 13999,
            }),
          create: jest.fn(),
        },
        leadPlanProposal: {
          findMany: jest.fn().mockResolvedValue([
            { id: 55, proposalNumber: 'PROP-2026-0055', leadId: 101, planId: 3, status: 'ACCEPTED' },
          ]),
        },
        plan: {
          findUnique: jest.fn().mockResolvedValue({
            id: 3,
            name: 'Enterprise Plan',
            code: 'ENTERPRISE',
            isActive: true,
          }),
        },
      };

      const service = makeLeadService(mockPrisma);
      const result = await service.assignProposedPlanToConvertedCustomer(101, 501);

      expect(result.status).toBe('ALREADY_ASSIGNED');
      expect(result.subscriptionId).toBe(701);
      expect(mockPrisma.customerSubscription.create).not.toHaveBeenCalled();
    });

    it('preserves existing ACTIVE subscription and does not overwrite it', async () => {
      const mockPrisma: any = {
        customerSubscription: {
          findFirst: jest.fn().mockResolvedValueOnce({
            id: 300,
            customerId: 501,
            planId: 2,
            status: 'ACTIVE',
            billingCycle: 'MONTHLY',
            originalAmount: 9999,
            proposalId: null,
            plan: { id: 2, code: 'PRO', name: 'Pro Plan' },
          }),
          create: jest.fn(),
        },
        leadPlanProposal: { findMany: jest.fn() },
        plan: { findUnique: jest.fn() },
      };

      const service = makeLeadService(mockPrisma);
      const result = await service.assignProposedPlanToConvertedCustomer(101, 501);

      expect(result).toMatchObject({
        status: 'PRESERVED_EXISTING_ACTIVE',
        subscriptionId: 300,
        planId: 2,
        planCode: 'PRO',
      });
      expect(mockPrisma.leadPlanProposal.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.customerSubscription.create).not.toHaveBeenCalled();
    });

    it('reports NO_PROPOSAL and never assigns a default plan when no sent/accepted proposal exists', async () => {
      const mockPrisma: any = {
        customerSubscription: {
          findFirst: jest.fn().mockResolvedValueOnce(null),
          create: jest.fn(),
        },
        leadPlanProposal: { findMany: jest.fn().mockResolvedValue([]) },
        plan: { findUnique: jest.fn() },
      };

      const service = makeLeadService(mockPrisma);
      const result = await service.assignProposedPlanToConvertedCustomer(101, 501);

      expect(result.status).toBe('NO_PROPOSAL');
      expect(mockPrisma.customerSubscription.create).not.toHaveBeenCalled();
    });

    it('reports PLAN_UNAVAILABLE when proposed plan is inactive or deleted', async () => {
      const mockPrisma: any = {
        customerSubscription: {
          findFirst: jest.fn().mockResolvedValueOnce(null),
          create: jest.fn(),
        },
        leadPlanProposal: {
          findMany: jest.fn().mockResolvedValue([
            { id: 55, leadId: 101, planId: 99, status: 'SENT' },
          ]),
        },
        plan: {
          findUnique: jest.fn().mockResolvedValue({ id: 99, name: 'Legacy', isActive: false }),
        },
      };

      const service = makeLeadService(mockPrisma);
      const result = await service.assignProposedPlanToConvertedCustomer(101, 501);

      expect(result.status).toBe('PLAN_UNAVAILABLE');
      expect(mockPrisma.customerSubscription.create).not.toHaveBeenCalled();
    });
  });

  describe('PlanAccessService.getEffectivePlan & InstallmentService.getRenewalStatus', () => {
    it('returns PENDING proposal-assigned plan and zero paid amount without fabricating payments', async () => {
      const startDate = new Date('2026-12-01T00:00:00.000Z');
      const endDate = new Date('2027-12-01T00:00:00.000Z');
      const mockPrisma: any = {
        customerSubscription: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 701,
              customerId: 501,
              planId: 3,
              proposalId: 55,
              status: 'PENDING',
              billingCycle: 'ANNUAL',
              startDate,
              endDate,
              originalAmount: 13999,
              plan: {
                id: 3,
                name: 'Enterprise Plan',
                code: 'ENTERPRISE',
                monthlyPrice: 1999,
                yearlyPrice: 14999,
                userLimit: 25,
                leadLimit: 10000,
                storageLimit: BigInt(10737418240),
                features: ['CRM', 'Proposals'],
              },
            },
          ]),
        },
        customPlanOrder: {
          findFirst: jest.fn().mockResolvedValue(null),
        },
        paymentHistory: {
          aggregate: jest.fn().mockResolvedValue({ _sum: { amount: null } }),
        },
        employee: { count: jest.fn().mockResolvedValue(0) },
        lead: { count: jest.fn().mockResolvedValue(0) },
        work: { count: jest.fn().mockResolvedValue(0) },
        customerEntitlement: { findMany: jest.fn().mockResolvedValue([]) },
        planEntitlement: { findMany: jest.fn().mockResolvedValue([]) },
      };

      const planAccess = new PlanAccessService(mockPrisma);
      const effective = await planAccess.getEffectivePlan(501);

      expect(effective).toMatchObject({
        planId: 3,
        planName: 'Enterprise Plan',
        planCode: 'ENTERPRISE',
        proposalId: 55,
        status: 'PENDING',
        paidAmount: 0,
        paymentStatus: 'PENDING',
      });
      expect((effective as any).totalAmount).toBeGreaterThan(0);
      expect((effective as any).pendingAmount).toBe((effective as any).totalAmount);
    });

    it('returns PENDING_PAYMENT / PARTIAL_PAYMENT in getRenewalStatus for non-installment proposal subscription', async () => {
      const startDate = new Date('2026-12-01T00:00:00.000Z');
      const endDate = new Date('2027-12-01T00:00:00.000Z');
      const mockPrisma: any = {
        customer: {
          findUnique: jest.fn().mockResolvedValue({ id: 501, name: 'Acme Corp' }),
        },
        customerSubscription: {
          findFirst: jest.fn().mockResolvedValue({
            id: 701,
            customerId: 501,
            planId: 3,
            proposalId: 55,
            status: 'PENDING',
            startDate,
            endDate,
            originalAmount: 10000,
            plan: { id: 3, name: 'Enterprise Plan', code: 'ENTERPRISE', monthlyPrice: 1999 },
          }),
        },
        subscriptionInstallment: {
          findMany: jest.fn().mockResolvedValue([]),
        },
        paymentHistory: {
          aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 4000 } }),
        },
      };

      const installmentService = new InstallmentService(mockPrisma, {} as any, {} as any);
      jest.spyOn(installmentService, 'getCustomerInstallmentSummary').mockResolvedValue(null as any);
      const renewal = await installmentService.getRenewalStatus(501);

      expect(renewal).toMatchObject({
        success: true,
        data: expect.objectContaining({
          subscriptionId: '701',
          status: 'PENDING_PAYMENT',
          planName: 'Enterprise Plan',
          totalAmount: 10000,
          paidAmount: 0,
          pendingAmount: 10000,
          subscriptionStatus: 'PENDING',
          proposalId: 55,
        }),
      });
    });
  });
});
