import { ExecutionContext, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import {
  DEV_DEPARTMENT_RESTRICTED_MESSAGE,
  DevelopmentDepartmentGuard,
} from './development-department.guard';

describe('DevelopmentDepartmentGuard (Strict Department Access)', () => {
  const makeContext = (user: any, query: any = {}, body: any = {}): ExecutionContext =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({ user, query, body }),
      }),
    }) as unknown as ExecutionContext;

  it('grants access to an active Development Department employee (code: DEV, name: Development)', async () => {
    const prisma: any = {
      employee: {
        findFirst: jest.fn(async () => ({
          id: 10,
          status: 'ACTIVE',
          department: { id: 3, name: 'Development', code: 'DEV' },
          designation: { id: 5, name: 'Flutter Developer' },
          user: { id: 100, isActive: true, deletedAt: null },
        })),
      },
    };
    const guard = new DevelopmentDepartmentGuard(prisma);
    await expect(guard.canActivate(makeContext({ id: 100 }))).resolves.toBe(true);
  });

  it.each([
    ['HR', 'Human Resources'],
    ['SALES', 'Sales'],
    ['MARKETING', 'Marketing'],
    ['ACCOUNTS', 'Accounts'],
    ['OPERATIONS', 'Operations'],
    ['SUPPORT', 'Customer Support'],
  ])('denies access (HTTP 403) to active %s department employee', async (code, name) => {
    const prisma: any = {
      employee: {
        findFirst: jest.fn(async () => ({
          id: 20,
          status: 'ACTIVE',
          department: { id: 4, name, code },
          user: { id: 200, isActive: true, deletedAt: null },
        })),
      },
    };
    const guard = new DevelopmentDepartmentGuard(prisma);
    await expect(guard.canActivate(makeContext({ id: 200 }))).rejects.toThrow(
      new ForbiddenException(DEV_DEPARTMENT_RESTRICTED_MESSAGE),
    );
  });

  it('denies access (HTTP 403) to an inactive Development Department employee', async () => {
    const prisma: any = {
      employee: {
        findFirst: jest.fn(async () => ({
          id: 30,
          status: 'INACTIVE',
          department: { id: 3, name: 'Development', code: 'DEV' },
          user: { id: 300, isActive: true, deletedAt: null },
        })),
      },
    };
    const guard = new DevelopmentDepartmentGuard(prisma);
    await expect(guard.canActivate(makeContext({ id: 300 }))).rejects.toThrow(ForbiddenException);
  });

  it('ignores spoofed departmentId in request body/query and enforces DB department', async () => {
    const prisma: any = {
      employee: {
        findFirst: jest.fn(async () => ({
          id: 40,
          status: 'ACTIVE',
          department: { id: 9, name: 'Sales', code: 'SALES' },
          user: { id: 400, isActive: true, deletedAt: null },
        })),
      },
    };
    const guard = new DevelopmentDepartmentGuard(prisma);
    await expect(
      guard.canActivate(makeContext({ id: 400 }, { departmentId: 'DEV' }, { departmentId: 3 })),
    ).rejects.toThrow(ForbiddenException);
  });

  it('rejects missing/expired authentication with HTTP 401', async () => {
    const prisma: any = { employee: { findFirst: jest.fn() } };
    const guard = new DevelopmentDepartmentGuard(prisma);
    await expect(guard.canActivate(makeContext(null))).rejects.toThrow(UnauthorizedException);
  });
});
