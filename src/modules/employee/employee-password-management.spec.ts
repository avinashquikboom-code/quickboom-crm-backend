import { ForbiddenException, NotFoundException, BadRequestException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { EmployeeService } from './employee.service';
import { EmployeeController } from './employee.controller';
import { SelfProfileService } from '../auth/self-profile.service';

describe('Admin Employee Password Management', () => {
  const createMockPrisma = () => {
    const state = {
      user: {
        id: 501,
        email: 'emp.rahul@quikboom.com',
        phone: '+919876543210',
        role: 'EMPLOYEE',
        isActive: true,
        isVerified: true,
        isPhoneVerified: true,
        mustChangePassword: false,
        passwordHash: bcrypt.hashSync('OldPass@123', 10),
        lastLoginAt: null,
        updatedAt: new Date(),
      },
      employee: {
        id: 42,
        customerId: 7,
        employeeCode: 'QBEMP0042',
        firstName: 'Rahul',
        lastName: 'Sharma',
        email: 'emp.rahul@quikboom.com',
        phone: '+919876543210',
        status: 'ACTIVE',
        mobileLoginEnabled: true,
        userId: 501,
      },
      refreshTokensRevoked: 0,
      sessionsDeleted: 0,
    };

    const tx = {
      user: {
        update: jest.fn(async ({ where, data }: any) => {
          if (where.id !== state.user.id) throw new Error('User not found');
          Object.assign(state.user, data);
          return state.user;
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          if (where.id === state.user.id && where.passwordHash === state.user.passwordHash) {
            Object.assign(state.user, data);
            return { count: 1 };
          }
          return { count: 0 };
        }),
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
      employee: {
        findFirst: jest.fn(async ({ where }: any) => {
          // Employee has no deletedAt column; Prisma rejects unknown filters at runtime.
          if ('deletedAt' in where) throw new Error('Unknown argument `deletedAt`');
          if (where.id !== state.employee.id) return null;
          if (where.customerId && Number(where.customerId) !== state.employee.customerId) return null;
          return { ...state.employee, user: { ...state.user } };
        }),
      },
      user: {
        findUnique: jest.fn(async ({ where }: any) => {
          if (where.id === state.user.id) return { ...state.user };
          return null;
        }),
        update: jest.fn(async ({ where, data }: any) => {
          if (where.id !== state.user.id) throw new Error('User not found');
          Object.assign(state.user, data);
          return { ...state.user };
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

  it('sets password with bcrypt, sets mustChangePassword, revokes tokens/sessions, and logs redacted audit', async () => {
    const prisma = createMockPrisma();
    const auditLogService = { create: jest.fn().mockResolvedValue(undefined) } as any;
    const service = new EmployeeService(prisma, undefined, undefined, auditLogService);

    const res = await service.setOrResetEmployeePassword({
      id: 42,
      customerId: 7,
      isSuperAdmin: false,
      adminUserId: 100,
      actionType: 'SET',
      dto: {
        newPassword: 'NewStrong@2026',
        confirmPassword: 'NewStrong@2026',
        forcePasswordChange: true,
        notifyEmail: true,
        notifyWhatsapp: false,
      },
    });

    expect(res.success).toBe(true);
    expect(res.forcePasswordChange).toBe(true);
    expect(res.sessionsRevoked).toBe(true);

    // New password matches bcrypt hash, old password rejected
    expect(await bcrypt.compare('NewStrong@2026', prisma.state.user.passwordHash)).toBe(true);
    expect(await bcrypt.compare('OldPass@123', prisma.state.user.passwordHash)).toBe(false);
    expect(prisma.state.user.mustChangePassword).toBe(true);
    expect(prisma.state.refreshTokensRevoked).toBe(1);
    expect(prisma.state.sessionsDeleted).toBe(1);

    // Audit log must never contain plain-text password or hash
    expect(auditLogService.create).toHaveBeenCalledTimes(1);
    const auditPayload = JSON.stringify(auditLogService.create.mock.calls[0][0]);
    expect(auditPayload).toContain('EMPLOYEE_PASSWORD_SET');
    expect(auditPayload).not.toContain('NewStrong@2026');
    expect(auditPayload).not.toContain(prisma.state.user.passwordHash);
  });

  it('clears mustChangePassword when employee changes password via SelfProfileService', async () => {
    const prisma = createMockPrisma();
    prisma.state.user.passwordHash = await bcrypt.hash('TempAdmin@2026', 10);
    prisma.state.user.mustChangePassword = true;

    const selfProfile = new SelfProfileService(prisma, {} as any);
    const res = await selfProfile.password(501, {
      currentPassword: 'TempAdmin@2026',
      newPassword: 'EmployeeOwn@2026',
    });

    expect(res).toEqual({ success: true, mustChangePassword: false });
    expect(prisma.state.user.mustChangePassword).toBe(false);
    expect(await bcrypt.compare('EmployeeOwn@2026', prisma.state.user.passwordHash)).toBe(true);
    expect(await bcrypt.compare('TempAdmin@2026', prisma.state.user.passwordHash)).toBe(false);
  });

  it('rejects weak or mismatched passwords and logs FAILED audit', async () => {
    const prisma = createMockPrisma();
    const auditLogService = { create: jest.fn().mockResolvedValue(undefined) } as any;
    const service = new EmployeeService(prisma, undefined, undefined, auditLogService);

    await expect(
      service.setOrResetEmployeePassword({
        id: 42,
        customerId: 7,
        adminUserId: 100,
        actionType: 'RESET',
        dto: {
          newPassword: 'weak',
          confirmPassword: 'weak',
          forcePasswordChange: true,
        },
      }),
    ).rejects.toThrow(BadRequestException);

    expect(auditLogService.create).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'EMPLOYEE_PASSWORD_RESET',
        status: 'FAILED',
      }),
    );
  });

  it('enforces tenant isolation on password management and account status', async () => {
    const prisma = createMockPrisma();
    const service = new EmployeeService(prisma);

    await expect(
      service.getEmployeeAccountStatus({
        id: 42,
        customerId: 999,
        isSuperAdmin: false,
      }),
    ).rejects.toThrow(NotFoundException);
  });

  it('returns safe account status without passwordHash', async () => {
    const prisma = createMockPrisma();
    prisma.state.user.mustChangePassword = true;
    const service = new EmployeeService(prisma);

    const status = await service.getEmployeeAccountStatus({
      id: 42,
      customerId: 7,
      isSuperAdmin: false,
    });

    expect(status.success).toBe(true);
    expect(status.data.mustChangePassword).toBe(true);
    expect(status.data.activeSessionCount).toBe(1);
    expect(status.data.activeRefreshTokenCount).toBe(2);
    expect((status.data as any).passwordHash).toBeUndefined();
  });

  it('rejects unauthorized employee caller with 403 ForbiddenException', async () => {
    const prisma = createMockPrisma();
    const service = new EmployeeService(prisma);
    const controller = new EmployeeController(service, {} as any, {} as any);

    const regularEmployeeUser = {
      id: 501,
      role: 'EMPLOYEE',
      customerId: 7,
      permissions: ['LEAD:VIEW'],
    };

    await expect(
      controller.setPassword(
        '42',
        {
          newPassword: 'NewStrong@2026',
          confirmPassword: 'NewStrong@2026',
          forcePasswordChange: true,
        },
        regularEmployeeUser,
        7,
      ),
    ).rejects.toThrow(ForbiddenException);
  });
});
