import { ForbiddenException } from '@nestjs/common';
import {
  assertCompanyAdminAppAccess,
  classifyCompanyAdminAccess,
} from './company-admin-app-access';

describe('Company Admin App Access Policy', () => {
  it('authorizes employee with RoleType.COMPANY_ADMIN or "Company Admin" name', async () => {
    const prisma: any = {
      userRole: { findMany: jest.fn().mockResolvedValue([]) },
      employee: {
        findFirst: jest.fn().mockResolvedValue({
          id: 12,
          status: 'ACTIVE',
          employeeModuleOverrides: [],
        }),
      },
    };

    const cat1 = await assertCompanyAdminAppAccess(prisma, {
      id: 100,
      role: 'EMPLOYEE',
      userRoles: [{ role: { name: 'Company Admin', type: 'COMPANY_ADMIN' } }],
    });
    expect(cat1).toBe('COMPANY_ADMIN');

    const cat2 = await assertCompanyAdminAppAccess(prisma, {
      id: 101,
      role: 'EMPLOYEE',
      userRoles: [{ role: { name: 'Company Admin', type: 'CUSTOM' } }],
    });
    expect(cat2).toBe('COMPANY_ADMIN');
  });

  it('authorizes employee with explicit COMPANY_ADMIN_APP override', () => {
    const category = classifyCompanyAdminAccess({
      userRole: 'EMPLOYEE',
      userRoles: [{ role: { name: 'Employee', type: 'CUSTOM' } }],
      employeeModuleOverrides: [
        { moduleKey: 'COMPANY_ADMIN_APP', override: 'ALLOW' },
      ],
    });
    expect(category).toBe('AUTHORIZED_EMPLOYEE');
  });

  it('rejects Sales, BPO, and Developer employees without COMPANY_ADMIN role (403)', async () => {
    const prisma: any = {
      userRole: { findMany: jest.fn().mockResolvedValue([]) },
      employee: {
        findFirst: jest.fn().mockResolvedValue({
          id: 20,
          status: 'ACTIVE',
          employeeModuleOverrides: [],
        }),
      },
    };

    for (const roleName of ['Sales Executive', 'BPO', 'Developer']) {
      await expect(
        assertCompanyAdminAppAccess(prisma, {
          id: 200,
          role: 'EMPLOYEE',
          userRoles: [{ role: { name: roleName, type: 'CUSTOM' } }],
        }),
      ).rejects.toThrow(ForbiddenException);
    }
  });

  it('rejects inactive employee even with COMPANY_ADMIN role', async () => {
    const prisma: any = {
      userRole: { findMany: jest.fn().mockResolvedValue([]) },
      employee: {
        findFirst: jest.fn().mockResolvedValue({
          id: 30,
          status: 'INACTIVE',
          employeeModuleOverrides: [],
        }),
      },
    };

    await expect(
      assertCompanyAdminAppAccess(prisma, {
        id: 300,
        role: 'EMPLOYEE',
        userRoles: [{ role: { name: 'Company Admin', type: 'COMPANY_ADMIN' } }],
      }),
    ).rejects.toThrow(ForbiddenException);
  });
});
