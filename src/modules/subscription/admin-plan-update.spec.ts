import { BadRequestException, ForbiddenException, NotFoundException, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { SubscriptionController } from './subscription.controller';
import { SubscriptionService } from './subscription.service';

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
        findUnique: jest.fn(async ({ where }: any) => plans.find((p) => p.id === where.id) || null),
        update: jest.fn(async ({ where, data }: any) => {
          const idx = plans.findIndex((p) => p.id === where.id);
          if (idx < 0) throw new Error('Not found');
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
});
