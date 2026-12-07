import { BadRequestException, ForbiddenException, NotFoundException, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { SubscriptionController } from './subscription.controller';
import { SubscriptionService } from './subscription.service';
import {
  addCalendarMonths,
  billingCycleDurationMonths,
  resolvePlanPriceForCycle,
} from './billing-cycle.util';

describe('Admin Plan PATCH /admin/plans/:id', () => {
  let controller: SubscriptionController;
  let service: SubscriptionService;
  let plans: any[];

  beforeEach(() => {
    plans = [
      {
        id: 6,
        name: 'Starter Plan',
        code: 'STARTER',
        description: 'Base plan',
        monthlyPrice: 1999,
        yearlyPrice: 19990,
        userLimit: 5,
        leadLimit: 500,
        storageLimit: BigInt(5368709120),
        features: ['CRM', 'WhatsApp'],
        isActive: true,
        deletedAt: null,
      },
    ];

    const prismaMock: any = {
      plan: {
        findUnique: jest.fn(async ({ where }: any) => {
          if (where.id !== undefined) return plans.find((p) => p.id === where.id) || null;
          if (where.code !== undefined) return plans.find((p) => p.code === where.code) || null;
          return null;
        }),
        create: jest.fn(async ({ data }: any) => {
          if (plans.some((p) => p.code === data.code)) {
            const err: any = new Error('Unique constraint failed on the fields: (`code`)');
            err.code = 'P2002';
            throw err;
          }
          const created = { id: plans.length + 10, ...data, deletedAt: null };
          plans.push(created);
          return created;
        }),
        update: jest.fn(async ({ where, data }: any) => {
          const idx = plans.findIndex((p) => p.id === where.id);
          if (idx < 0) throw new Error('Not found');
          if (data.code && plans.some((p, i) => i !== idx && p.code === data.code)) {
            const err: any = new Error('Unique constraint failed on the fields: (`code`)');
            err.code = 'P2002';
            throw err;
          }
          plans[idx] = { ...plans[idx], ...data };
          return plans[idx];
        }),
      },
    };

    service = new SubscriptionService(prismaMock, {} as any, {} as any);
    controller = new SubscriptionController(service, {} as any, {} as any, {} as any);
  });

  it('registers distinct PATCH and PUT route handlers for admin/plans/:id and admin/subscription-plans/:id', () => {
    expect(Reflect.getMetadata(PATH_METADATA, SubscriptionController.prototype.patchPlanAdmin)).toBe('admin/plans/:id');
    expect(Reflect.getMetadata(METHOD_METADATA, SubscriptionController.prototype.patchPlanAdmin)).toBe(RequestMethod.PATCH);

    expect(Reflect.getMetadata(PATH_METADATA, SubscriptionController.prototype.updatePlanAdmin)).toBe('admin/plans/:id');
    expect(Reflect.getMetadata(METHOD_METADATA, SubscriptionController.prototype.updatePlanAdmin)).toBe(RequestMethod.PUT);

    expect(Reflect.getMetadata(PATH_METADATA, SubscriptionController.prototype.patchSubscriptionPlanAdmin)).toBe('admin/subscription-plans/:id');
    expect(Reflect.getMetadata(METHOD_METADATA, SubscriptionController.prototype.patchSubscriptionPlanAdmin)).toBe(RequestMethod.PATCH);

    expect(Reflect.getMetadata(PATH_METADATA, SubscriptionController.prototype.updateSubscriptionPlanStatusAdmin)).toBe('admin/subscription-plans/:id/status');
    expect(Reflect.getMetadata(METHOD_METADATA, SubscriptionController.prototype.updateSubscriptionPlanStatusAdmin)).toBe(RequestMethod.PATCH);
  });

  it('rejects non-admin users with ForbiddenException', async () => {
    await expect(
      controller.patchPlanAdmin('6', { name: 'Hacked' }, { id: 9, role: 'CUSTOMER' }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('performs partial updates without overwriting omitted fields and validates inputs', async () => {
    const adminUser = { id: 1, role: 'ADMIN' };

    const renamed = await controller.patchPlanAdmin('6', { name: 'Pro Growth' }, adminUser);
    expect(renamed.name).toBe('Pro Growth');
    expect(renamed.monthlyPrice).toBe(1999);
    expect(renamed.userLimit).toBe(5);
    expect(renamed.leadLimit).toBe(500);
    expect(renamed.features).toEqual(['CRM', 'WhatsApp']);
    expect(renamed.isActive).toBe(true);

    const repriced = await controller.patchPlanAdmin(
      '6',
      { monthlyPrice: 2499, features: ['CRM', 'POS'], userLimit: 10 },
      adminUser,
    );
    expect(repriced.name).toBe('Pro Growth');
    expect(repriced.monthlyPrice).toBe(2499);
    expect(repriced.userLimit).toBe(10);
    expect(repriced.leadLimit).toBe(500);
    expect(repriced.features).toEqual(['CRM', 'POS']);

    await expect(
      controller.patchPlanAdmin('6', { monthlyPrice: -100 }, adminUser),
    ).rejects.toThrow(BadRequestException);

    await expect(
      controller.patchPlanAdmin('999', { name: 'Missing' }, adminUser),
    ).rejects.toThrow(NotFoundException);
  });

  it('auto-generates unique codes for duplicate names, handles concurrent P2002 races, and rejects duplicate manual codes cleanly', async () => {
    const adminUser = { id: 1, role: 'ADMIN' };

    const first = await controller.createPlanAdmin(
      { name: 'Premium Growth Plan', monthlyPrice: 4999 },
      adminUser,
    );
    expect(first.code).toBe('PREMIUM_GROWTH_PLAN');

    const second = await controller.createPlanAdmin(
      { name: 'Premium Growth Plan', monthlyPrice: 5999 },
      adminUser,
    );
    expect(second.code).toBe('PREMIUM_GROWTH_PLAN_2');

    // Manual duplicate code must return clean BadRequestException (never raw P2002)
    await expect(
      controller.createPlanAdmin({ name: 'Another Plan', code: 'starter', monthlyPrice: 999 }, adminUser),
    ).rejects.toThrow(BadRequestException);

    // Concurrent creation race: two simultaneous creates with identical names
    const [concA, concB] = await Promise.all([
      controller.createPlanAdmin({ name: 'Flash Tier', monthlyPrice: 1000 }, adminUser),
      controller.createPlanAdmin({ name: 'Flash Tier', monthlyPrice: 1000 }, adminUser),
    ]);
    expect(concA.code).not.toBe(concB.code);
    expect([concA.code, concB.code].sort()).toEqual(['FLASH_TIER', 'FLASH_TIER_2']);

    // Editing an existing plan without changing its code succeeds
    const unchangedCodeEdit = await controller.patchPlanAdmin(
      String(first.id),
      { code: 'PREMIUM_GROWTH_PLAN', monthlyPrice: 5199 },
      adminUser,
    );
    expect(unchangedCodeEdit.code).toBe('PREMIUM_GROWTH_PLAN');
    expect(unchangedCodeEdit.monthlyPrice).toBe(5199);

    // Editing a plan to an already-used code throws clean BadRequestException
    await expect(
      controller.patchPlanAdmin(String(first.id), { code: 'STARTER' }, adminUser),
    ).rejects.toThrow(BadRequestException);
  });

  it('supports Monthly, Quarterly, Half-Yearly, and Yearly pricing, durations, and calendar-month arithmetic', async () => {
    const adminUser = { id: 1, role: 'ADMIN' };

    const fourCyclePlan = await controller.createPlanAdmin(
      {
        name: 'Agency Scale',
        monthlyPrice: 5000,
        quarterlyPrice: 14000,
        halfYearlyPrice: 27000,
        yearlyPrice: 50000,
      },
      adminUser,
    );
    expect(fourCyclePlan.monthlyPrice).toBe(5000);
    expect(fourCyclePlan.quarterlyPrice).toBe(14000);
    expect(fourCyclePlan.halfYearlyPrice).toBe(27000);
    expect(fourCyclePlan.yearlyPrice).toBe(50000);

    // Omitted quarterly/halfYearly prices stay null (never auto-calculated)
    const twoCyclePlan = await controller.createPlanAdmin(
      { name: 'Basic Monthly', monthlyPrice: 1000, yearlyPrice: 10000 },
      adminUser,
    );
    expect(twoCyclePlan.quarterlyPrice).toBeNull();
    expect(twoCyclePlan.halfYearlyPrice).toBeNull();
    expect(() => resolvePlanPriceForCycle(twoCyclePlan, 'QUARTERLY')).toThrow(BadRequestException);
    expect(() => resolvePlanPriceForCycle(twoCyclePlan, 'HALF_YEARLY')).toThrow(BadRequestException);

    // Exact cycle durations & prices
    expect(billingCycleDurationMonths('MONTHLY')).toBe(1);
    expect(billingCycleDurationMonths('QUARTERLY')).toBe(3);
    expect(billingCycleDurationMonths('HALF_YEARLY')).toBe(6);
    expect(billingCycleDurationMonths('YEARLY')).toBe(12);
    expect(resolvePlanPriceForCycle(fourCyclePlan, 'QUARTERLY')).toBe(14000);
    expect(resolvePlanPriceForCycle(fourCyclePlan, 'HALF_YEARLY')).toBe(27000);

    // Calendar-month clamping for month-end & leap years
    expect(addCalendarMonths(new Date('2024-01-31T00:00:00.000Z'), 1).toISOString().slice(0, 10)).toBe('2024-02-29');
    expect(addCalendarMonths(new Date('2025-01-31T00:00:00.000Z'), 1).toISOString().slice(0, 10)).toBe('2025-02-28');
    expect(addCalendarMonths(new Date('2026-01-31T00:00:00.000Z'), 3).toISOString().slice(0, 10)).toBe('2026-04-30');
    expect(addCalendarMonths(new Date('2026-08-31T00:00:00.000Z'), 6).toISOString().slice(0, 10)).toBe('2027-02-28');
    expect(addCalendarMonths(new Date('2024-02-29T00:00:00.000Z'), 12).toISOString().slice(0, 10)).toBe('2025-02-28');
  });
});
