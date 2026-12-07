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
        // Mirrors the real code lookup: equals / startsWith, case-insensitive
        findMany: jest.fn(async ({ where }: any) => {
          const matches = (code: string) =>
            (where.OR || []).some((cond: any) => {
              const c = String(code).toUpperCase();
              if (cond.code?.equals) return c === String(cond.code.equals).toUpperCase();
              if (cond.code?.startsWith) return c.startsWith(String(cond.code.startsWith).toUpperCase());
              return false;
            });
          return plans.filter((p) => matches(p.code)).map((p) => ({ code: p.code }));
        }),
        findFirst: jest.fn(async ({ where }: any) =>
          plans.find((p) => p.name === where.name && (!where.id?.not || p.id !== where.id.not)) || null,
        ),
        // Real DB has unique indexes on BOTH Plan.name and Plan.code (soft-deleted rows included)
        create: jest.fn(async ({ data }: any) => {
          // yield so concurrent creates interleave like real requests
          await new Promise((r) => setImmediate(r));
          for (const field of ['name', 'code']) {
            if (plans.some((p) => p[field] === data[field])) {
              const err: any = new Error(`Unique constraint failed on the fields: (\`${field}\`)`);
              err.code = 'P2002';
              err.meta = { target: [field] };
              throw err;
            }
          }
          const created = { id: plans.length + 10, ...data, deletedAt: null };
          plans.push(created);
          return created;
        }),
        update: jest.fn(async ({ where, data }: any) => {
          const idx = plans.findIndex((p) => p.id === where.id);
          if (idx < 0) throw new Error('Not found');
          for (const field of ['name', 'code']) {
            if (data[field] && plans.some((p, i) => i !== idx && p[field] === data[field])) {
              const err: any = new Error(`Unique constraint failed on the fields: (\`${field}\`)`);
              err.code = 'P2002';
              err.meta = { target: [field] };
              throw err;
            }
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

  it('auto-generates unique codes, retries P2002 code races without a fixed limit, and reports name/code clashes clearly', async () => {
    const adminUser = { id: 1, role: 'ADMIN' };

    // 1. Blank code -> generated from name ("Plan" suffix dropped)
    const first = await controller.createPlanAdmin(
      { name: 'Premium Growth Plan', code: '   ', monthlyPrice: 4999 },
      adminUser,
    );
    expect(first.code).toBe('PREMIUM_GROWTH');

    // 2. Similar names that normalise to the same base get _2, _3, ...
    const second = await controller.createPlanAdmin({ name: 'Premium Growth', monthlyPrice: 5999 }, adminUser);
    expect(second.code).toBe('PREMIUM_GROWTH_2');
    const third = await controller.createPlanAdmin({ name: 'Premium-Growth!', monthlyPrice: 5999 }, adminUser);
    expect(third.code).toBe('PREMIUM_GROWTH_3');

    // Existing lower/mixed-case code counts as taken (case-insensitive)
    plans.push({ id: 90, name: 'Legacy', code: 'premium_growth_4', deletedAt: new Date() });
    const fifth = await controller.createPlanAdmin({ name: 'Premium Growth Pro Plan', monthlyPrice: 1 }, adminUser);
    expect(fifth.code).toBe('PREMIUM_GROWTH_PRO');
    const afterLegacy = await controller.createPlanAdmin({ name: 'PREMIUM growth', monthlyPrice: 1 }, adminUser);
    expect(afterLegacy.code).toBe('PREMIUM_GROWTH_5');

    // Far past the old 25-attempt limit
    for (let n = 6; n <= 40; n++) {
      plans.push({ id: 1000 + n, name: `Filler ${n}`, code: `PREMIUM_GROWTH_${n}`, deletedAt: null });
    }
    const many = await controller.createPlanAdmin({ name: 'Premium  Growth  ', monthlyPrice: 1 }, adminUser);
    expect(many.code).toBe('PREMIUM_GROWTH_41');

    // 3. Same name as an existing (or soft-deleted) plan -> clear name error, not the old code error
    await expect(
      controller.createPlanAdmin({ name: 'Premium Growth Plan', monthlyPrice: 1 }, adminUser),
    ).rejects.toThrow('A plan named "Premium Growth Plan" already exists');
    await expect(
      controller.createPlanAdmin({ name: 'Legacy', monthlyPrice: 1 }, adminUser),
    ).rejects.toThrow('A deleted plan named "Legacy" still exists');

    // 4/5. Manual unique code works; duplicate manual code (any case) is rejected cleanly
    const manual = await controller.createPlanAdmin({ name: 'Custom Tier', code: 'ent-001', monthlyPrice: 1 }, adminUser);
    expect(manual.code).toBe('ENT_001');
    await expect(
      controller.createPlanAdmin({ name: 'Another Plan', code: 'starter', monthlyPrice: 999 }, adminUser),
    ).rejects.toThrow('Plan code "STARTER" is already in use');

    // 6. Concurrent creates resolving to the same base -> distinct codes via P2002 retry
    const results = await Promise.all(
      ['Flash Tier', 'Flash Tier Plan', 'flash tier!', 'Flash-Tier'].map((name) =>
        controller.createPlanAdmin({ name, monthlyPrice: 1000 }, adminUser),
      ),
    );
    expect(results.map((r: any) => r.code).sort()).toEqual(['FLASH_TIER', 'FLASH_TIER_2', 'FLASH_TIER_3', 'FLASH_TIER_4']);

    // 7. Editing an existing plan without changing its code succeeds
    const unchangedCodeEdit = await controller.patchPlanAdmin(
      String(first.id),
      { code: 'PREMIUM_GROWTH', monthlyPrice: 5199 },
      adminUser,
    );
    expect(unchangedCodeEdit.code).toBe('PREMIUM_GROWTH');
    expect(unchangedCodeEdit.monthlyPrice).toBe(5199);

    // Editing to a used code / used name gives the matching message
    await expect(
      controller.patchPlanAdmin(String(first.id), { code: 'STARTER' }, adminUser),
    ).rejects.toThrow('Plan code "STARTER" is already in use');
    await expect(
      controller.patchPlanAdmin(String(first.id), { name: 'Starter Plan' }, adminUser),
    ).rejects.toThrow('A plan named "Starter Plan" already exists');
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
