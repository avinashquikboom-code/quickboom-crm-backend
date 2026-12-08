import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { RoleType } from '@prisma/client';
import { CustomerService } from './customer.service';
import { CustomerController } from './customer.controller';

describe('Admin Customer Password Management', () => {
  const createMockPrisma = (opts: { withAuthUser?: boolean; customerActive?: boolean; email?: string | null } = {}) => {
    const withAuthUser = opts.withAuthUser ?? true;
    const state = {
      customer: {
        id: 88,
        name: 'Acme Studio',
        companyName: 'Acme Studio Pvt Ltd',
        email: opts.email !== undefined ? opts.email : 'owner@acmestudio.in',
        phone: '+919988776655',
        isActive: opts.customerActive ?? true,
      },
      users: withAuthUser
        ? [
            {
              id: 701,
              customerId: 88,
              email: 'owner@acmestudio.in',
              phone: '+919988776655',
              firstName: 'Acme',
              lastName: 'Studio',
              isActive: true,
              isVerified: true,
              isPhoneVerified: true,
              mustChangePassword: false,
              passwordHash: bcrypt.hashSync('OldCust@123', 10),
              updatedAt: new Date(),
              employee: null,
              userRoles: [{ role: { id: 10, name: 'Customer Administrator', type: RoleType.CUSTOMER_ADMIN } }],
            },
          ]
        : ([] as any[]),
      conflictingEmailUser: null as any,
      refreshTokensRevoked: 0,
      sessionsDeleted: 0,
    };

    const tx = {
      user: {
        findFirst: jest.fn(async ({ where }: any) => {
          if (state.conflictingEmailUser && where.email === state.conflictingEmailUser.email) {
            return state.conflictingEmailUser;
          }
          if ((state as any).conflictingPhoneUser && where.phone === (state as any).conflictingPhoneUser.phone) {
            return (state as any).conflictingPhoneUser;
          }
          return null;
        }),
        create: jest.fn(async ({ data }: any) => {
          const created = {
            id: 702,
            ...data,
            employee: null,
            userRoles: [],
            updatedAt: new Date(),
          };
          state.users.push(created);
          return created;
        }),
        update: jest.fn(async ({ where, data }: any) => {
          const found = state.users.find((u) => u.id === where.id);
          if (!found) throw new Error('User not found');
          Object.assign(found, data);
          return found;
        }),
      },
      role: {
        findFirst: jest.fn(async () => ({ id: 11, name: 'Customer Administrator', type: RoleType.CUSTOMER_ADMIN })),
        create: jest.fn(async ({ data }: any) => ({ id: 11, ...data })),
      },
      userRole: {
        create: jest.fn(async ({ data }: any) => data),
      },
      refreshToken: {
        updateMany: jest.fn(async () => {
          state.refreshTokensRevoked += 1;
          return { count: 2 };
        }),
      },
      session: {
        deleteMany: jest.fn(async () => {
          state.sessionsDeleted += 1;
          return { count: 1 };
        }),
      },
    };

    const prisma: any = {
      state,
      customer: {
        findFirst: jest.fn(async ({ where }: any) => {
          if (where.id !== state.customer.id) return null;
          return { ...state.customer, users: state.users };
        }),
      },
      refreshToken: {
        count: jest.fn(async () => 2),
      },
      session: {
        count: jest.fn(async () => 1),
      },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };

    return prisma;
  };

  const adminActor = {
    id: 1,
    role: 'SUPER_ADMIN',
    permissions: ['*'],
  };

  it('creates login access with bcrypt password when customer has no auth account (Set Password)', async () => {
    const prisma = createMockPrisma({ withAuthUser: false });
    const auditLogService = { create: jest.fn().mockResolvedValue(undefined) } as any;
    const service = new CustomerService(prisma, {} as any, {} as any, undefined, auditLogService);

    const res = await service.setOrResetCustomerPassword({
      id: 88,
      actor: adminActor,
      actionType: 'SET',
      dto: {
        newPassword: 'CustStrong@2026',
        confirmPassword: 'CustStrong@2026',
        forcePasswordChange: true,
      },
    });

    expect(res.success).toBe(true);
    expect(res.accountCreated).toBe(true);
    expect(res.hasAuthAccount).toBe(true);
    expect(res.forcePasswordChange).toBe(true);
    expect(prisma.state.users).toHaveLength(1);
    expect(await bcrypt.compare('CustStrong@2026', prisma.state.users[0].passwordHash)).toBe(true);
    expect(prisma.state.users[0].mustChangePassword).toBe(true);

    const auditPayload = JSON.stringify(auditLogService.create.mock.calls[0][0]);
    expect(auditPayload).toContain('CUSTOMER_PASSWORD_SET');
    expect(auditPayload).not.toContain('CustStrong@2026');
    expect(auditPayload).not.toContain(prisma.state.users[0].passwordHash);
  });

  it('resets existing customer password, revokes sessions/tokens, and rejects old password', async () => {
    const prisma = createMockPrisma({ withAuthUser: true });
    const auditLogService = { create: jest.fn().mockResolvedValue(undefined) } as any;
    const service = new CustomerService(prisma, {} as any, {} as any, undefined, auditLogService);

    const res = await service.setOrResetCustomerPassword({
      id: 88,
      actor: adminActor,
      actionType: 'RESET',
      dto: {
        newPassword: 'ResetCust@2026',
        confirmPassword: 'ResetCust@2026',
        forcePasswordChange: true,
      },
    });

    expect(res.success).toBe(true);
    expect(res.accountCreated).toBe(false);
    expect(prisma.state.users).toHaveLength(1);
    expect(await bcrypt.compare('ResetCust@2026', prisma.state.users[0].passwordHash)).toBe(true);
    expect(await bcrypt.compare('OldCust@123', prisma.state.users[0].passwordHash)).toBe(false);
    expect(prisma.state.refreshTokensRevoked).toBe(1);
    expect(prisma.state.sessionsDeleted).toBe(1);

    const auditPayload = JSON.stringify(auditLogService.create.mock.calls[0][0]);
    expect(auditPayload).toContain('CUSTOMER_PASSWORD_RESET');
    expect(auditPayload).not.toContain('ResetCust@2026');
  });

  it('prevents duplicate user creation if email already exists on another account', async () => {
    const prisma = createMockPrisma({ withAuthUser: false });
    prisma.state.conflictingEmailUser = { id: 999, email: 'owner@acmestudio.in', customerId: 12 };
    const service = new CustomerService(prisma, {} as any, {} as any);

    await expect(
      service.setOrResetCustomerPassword({
        id: 88,
        actor: adminActor,
        actionType: 'SET',
        dto: {
          newPassword: 'CustStrong@2026',
          confirmPassword: 'CustStrong@2026',
          forcePasswordChange: false,
        },
      }),
    ).rejects.toThrow(ConflictException);
  });

  it('requires valid customer email when creating login access', async () => {
    const prisma = createMockPrisma({ withAuthUser: false, email: null });
    const service = new CustomerService(prisma, {} as any, {} as any);

    await expect(
      service.setOrResetCustomerPassword({
        id: 88,
        actor: adminActor,
        actionType: 'SET',
        dto: {
          newPassword: 'CustStrong@2026',
          confirmPassword: 'CustStrong@2026',
        },
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('returns safe customer account status without passwordHash', async () => {
    const prisma = createMockPrisma({ withAuthUser: true, customerActive: false });
    const service = new CustomerService(prisma, {} as any, {} as any);

    const status = await service.getCustomerAccountStatus(88, adminActor);
    expect(status.success).toBe(true);
    expect(status.data.hasAuthAccount).toBe(true);
    expect(status.data.customerActive).toBe(false);
    expect(status.data.activeSessionCount).toBe(1);
    expect((status.data as any).passwordHash).toBeUndefined();
  });

  it('rejects unauthorized caller with ForbiddenException', async () => {
    const prisma = createMockPrisma({ withAuthUser: true });
    const service = new CustomerService(prisma, {} as any, {} as any);
    const controller = new CustomerController(service, {} as any, {} as any, {} as any);

    const unauthorizedEmployee = {
      id: 501,
      role: 'EMPLOYEE',
      customerId: 7,
      permissions: ['LEAD:VIEW'],
    };

    await expect(
      controller.resetPassword(
        '88',
        {
          newPassword: 'ResetCust@2026',
          confirmPassword: 'ResetCust@2026',
          forcePasswordChange: true,
        },
        unauthorizedEmployee,
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  it.each(['Cust@2026', 'QuickBoom#1', 'HopKid99!', 'Admin_Pass8'])(
    'accepts 8+ char password meeting complexity requirements: %s',
    async (pwd) => {
      const prisma = createMockPrisma({ withAuthUser: true });
      const service = new CustomerService(prisma, {} as any, {} as any);

      const res = await service.setOrResetCustomerPassword({
        id: 88,
        actor: adminActor,
        actionType: 'RESET',
        dto: {
          newPassword: pwd,
          confirmPassword: pwd,
          forcePasswordChange: false,
        },
      });

      expect(res.success).toBe(true);
      expect(await bcrypt.compare(pwd, prisma.state.users[0].passwordHash)).toBe(true);
    },
  );

  it.each([
    ['Ab1@567', 'Ab1@567'], // < 8 chars
    ['abcdefgh', 'abcdefgh'], // no uppercase / digit / special
    ['ABCDEFGH', 'ABCDEFGH'], // no lowercase / digit / special
    ['Abcdefgh', 'Abcdefgh'], // no digit / special
    ['12345678', '12345678'], // no letters
    ['', ''],
    ['Cust@2026', 'Cust@2027'], // mismatch
  ])(
    'rejects invalid, weak, or mismatched customer password (%s / %s)',
    async (pwd, confirm) => {
      const prisma = createMockPrisma({ withAuthUser: true });
      const service = new CustomerService(prisma, {} as any, {} as any);

      await expect(
        service.setOrResetCustomerPassword({
          id: 88,
          actor: adminActor,
          actionType: 'RESET',
          dto: {
            newPassword: pwd,
            confirmPassword: confirm,
            forcePasswordChange: false,
          },
        }),
      ).rejects.toThrow(BadRequestException);
    },
  );

  it('creates customer login with phone=null if phone already exists on another user (avoids P2002)', async () => {
    const prisma = createMockPrisma({ withAuthUser: false });
    (prisma.state as any).conflictingPhoneUser = { id: 888, phone: '+919988776655' };
    const service = new CustomerService(prisma, {} as any, {} as any);

    const res = await service.setOrResetCustomerPassword({
      id: 88,
      actor: adminActor,
      actionType: 'SET',
      dto: {
        newPassword: 'CustStrong@2026',
        confirmPassword: 'CustStrong@2026',
        forcePasswordChange: false,
      },
    });

    expect(res.success).toBe(true);
    expect(res.accountCreated).toBe(true);
    expect(prisma.state.users[0].phone).toBeNull();
  });
});
