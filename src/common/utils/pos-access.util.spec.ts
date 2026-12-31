import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionsGuard } from '../guards/permissions.guard';
import { assertPosScopeAccess, resolvePosAccessContext } from './pos-access.util';

describe('pos-access.util', () => {
  it('allows Super Admin / Admin across all branches', () => {
    const ctx = resolvePosAccessContext({ id: 1, role: 'SUPER_ADMIN', email: 'admin@quikboom.com' });
    expect(ctx.authorized).toBe(true);
    expect(ctx.isAdmin).toBe(true);
    expect(ctx.canAccessAllBranches).toBe(true);
  });

  it('allows active employee with explicit POS permission and assigned branch', () => {
    const ctx = resolvePosAccessContext({
      id: 10,
      role: 'CUSTOM',
      permissions: [{ module: 'POS', action: 'VIEW' }, { module: 'POS', action: 'CREATE' }],
      employee: { id: 5, customerId: 2, status: 'ACTIVE', branch: 'Vadodara Branch', firstName: 'Aarav', lastName: 'Patel' },
    });
    expect(ctx.authorized).toBe(true);
    expect(ctx.assignedBranch).toBe('Vadodara Branch');
    expect(ctx.allowedBranches).toEqual(['Vadodara Branch']);
    expect(ctx.canAccessAllBranches).toBe(false);
    expect(() => assertPosScopeAccess({
      id: 10,
      role: 'CUSTOM',
      permissions: [{ module: 'POS', action: 'VIEW' }],
      employee: { id: 5, customerId: 2, status: 'ACTIVE', branch: 'Vadodara Branch' },
    }, 'MANAGE')).toThrow(ForbiddenException);
  });

  it('allows POS_CASHIER role with assigned branch', () => {
    const ctx = resolvePosAccessContext({
      id: 11,
      roles: ['POS Cashier'],
      permissions: [],
      employee: { id: 6, customerId: 2, status: 'ACTIVE', branch: 'Head Office' },
    });
    expect(ctx.authorized).toBe(true);
    expect(ctx.posPermissions).toContain('RECORD_PAYMENT');
  });

  it('denies Store Manager without explicit POS permission or override', () => {
    const ctx = resolvePosAccessContext({
      id: 12,
      roles: ['Store Manager'],
      permissions: [],
      employee: { id: 7, customerId: 2, status: 'ACTIVE', branch: 'Head Office', employeeModuleOverrides: [] },
    });
    expect(ctx.authorized).toBe(false);
  });

  it('denies regular employee without POS permission', () => {
    const ctx = resolvePosAccessContext({
      id: 13,
      role: 'EMPLOYEE',
      permissions: [{ module: 'LEADS', action: 'VIEW' }],
      employee: { id: 8, customerId: 2, status: 'ACTIVE', branch: 'Head Office' },
    });
    expect(ctx.authorized).toBe(false);
    expect(() => assertPosScopeAccess({
      id: 13,
      role: 'EMPLOYEE',
      permissions: [{ module: 'LEADS', action: 'VIEW' }],
      employee: { id: 8, customerId: 2, status: 'ACTIVE', branch: 'Head Office' },
    })).toThrow(ForbiddenException);
  });

  it('denies inactive employee', () => {
    const ctx = resolvePosAccessContext({
      id: 14,
      roles: ['POS_CASHIER'],
      permissions: [{ module: 'POS', action: 'VIEW' }],
      employee: { id: 9, customerId: 2, status: 'INACTIVE', branch: 'Head Office' },
    });
    expect(ctx.authorized).toBe(false);
  });

  it('denies employee without assigned branch unless MANAGE permission granted', () => {
    const ctx = resolvePosAccessContext({
      id: 15,
      roles: ['POS_CASHIER'],
      permissions: [],
      employee: { id: 10, customerId: 2, status: 'ACTIVE', branch: '' },
    });
    expect(ctx.authorized).toBe(false);
  });

  it('allows employee when EmployeeModuleOverride grants POS ALLOW and denies on DENY', () => {
    const allowed = resolvePosAccessContext({
      id: 16,
      role: 'EMPLOYEE',
      permissions: [],
      employee: {
        id: 11,
        customerId: 2,
        status: 'ACTIVE',
        branch: 'Head Office',
        employeeModuleOverrides: [{ moduleKey: 'POS', override: 'ALLOW' }],
      },
    });
    expect(allowed.authorized).toBe(true);

    const denied = resolvePosAccessContext({
      id: 17,
      roles: ['POS_CASHIER'],
      permissions: [],
      employee: {
        id: 12,
        customerId: 2,
        status: 'ACTIVE',
        branch: 'Head Office',
        employeeModuleOverrides: [{ moduleKey: 'POS', override: 'DENY' }],
      },
    });
    expect(denied.authorized).toBe(false);
  });
});

describe('PermissionsGuard POS_ONLY scope', () => {
  const makeContext = (user: any) =>
    ({
      getHandler: () => ({}),
      getClass: () => ({}),
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
    }) as any;

  it('allows authorized POS_ONLY session on CUSTOMER_INVOICES:DOWNLOAD and blocks non-POS Admin modules', () => {
    const posUser = {
      id: 3,
      role: 'Field Sales Executive',
      roles: ['Field Sales Executive'],
      posScope: 'POS_ONLY',
      permissions: [],
      employee: {
        id: 2,
        customerId: 2,
        status: 'ACTIVE',
        branch: 'Head Office',
        employeeModuleOverrides: [{ moduleKey: 'POS', override: 'ALLOW' }],
      },
    };

    const allowDownloadReflector = {
      getAllAndOverride: jest
        .fn()
        .mockReturnValueOnce(false)
        .mockReturnValueOnce([{ module: 'CUSTOMER_INVOICES', action: 'DOWNLOAD' }]),
    } as unknown as Reflector;
    expect(new PermissionsGuard(allowDownloadReflector).canActivate(makeContext(posUser))).toBe(true);

    const adminModuleReflector = {
      getAllAndOverride: jest
        .fn()
        .mockReturnValueOnce(false)
        .mockReturnValueOnce([{ module: 'CUSTOMERS', action: 'VIEW' }]),
    } as unknown as Reflector;
    expect(() => new PermissionsGuard(adminModuleReflector).canActivate(makeContext(posUser))).toThrow(
      ForbiddenException,
    );
  });
});
