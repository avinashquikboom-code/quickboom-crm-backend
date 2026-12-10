import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { CompanyAdminGuard, WorkspaceContext } from './company-admin.guard';
import { CompanyAdminService } from './company-admin.service';

describe('CompanyAdminGuard & CompanyAdminService', () => {
  const ctx: WorkspaceContext = {
    userId: 10,
    customerId: 100,
    workspaceRole: 'COMPANY_ADMIN',
    employeeId: null,
    departmentId: null,
    permissions: ['dashboard:view', 'employees:view', 'issues:manage', 'tasks:manage'],
    isSuperAdmin: false,
  };

  it('denies developer role in CompanyAdminGuard', async () => {
    const prisma: any = {
      user: {
        findFirst: jest.fn().mockResolvedValue({
          id: 50,
          customerId: 100,
          isActive: true,
          deletedAt: null,
          userRoles: [],
          employee: {
            id: 5,
            customerId: 100,
            departmentId: 1,
            designation: { name: 'Flutter Developer' },
            ledTeams: [],
          },
        }),
      },
    };
    const guard = new CompanyAdminGuard(prisma, new Reflector());
    const execCtx: any = {
      switchToHttp: () => ({ getRequest: () => ({ user: { id: 50, role: 'EMPLOYEE' } }) }),
      getHandler: () => ({}),
      getClass: () => ({}),
    };

    await expect(guard.canActivate(execCtx)).rejects.toThrow(ForbiddenException);
  });

  it('allows COMPANY_ADMIN without granting Super Admin access', async () => {
    const prisma: any = {
      user: {
        findFirst: jest.fn().mockResolvedValue({
          id: 10,
          customerId: 100,
          isActive: true,
          deletedAt: null,
          userRoles: [{ role: { type: 'TENANT_ADMIN', name: 'Company Admin', rolePermissions: [] } }],
          employee: null,
        }),
      },
    };
    const req: any = { user: { id: 10, role: 'COMPANY_ADMIN' } };
    const guard = new CompanyAdminGuard(prisma, new Reflector());
    const execCtx: any = {
      switchToHttp: () => ({ getRequest: () => req }),
      getHandler: () => ({}),
      getClass: () => ({}),
    };

    await expect(guard.canActivate(execCtx)).resolves.toBe(true);
    expect(req.workspaceContext.workspaceRole).toBe('COMPANY_ADMIN');
    expect(req.workspaceContext.isSuperAdmin).toBe(false);
    expect(req.workspaceContext.customerId).toBe(100);
  });

  it('prevents cross-company IDOR in getEmployeeDetails', async () => {
    const prisma: any = {
      employee: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const service = new CompanyAdminService(prisma, { sendPushNotification: jest.fn() } as any);
    await expect(service.getEmployeeDetails(ctx, 999)).rejects.toThrow(NotFoundException);
    expect(prisma.employee.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 999, customerId: 100 }),
      }),
    );
  });

  it('converts approved feature request issue into linked task transactionally', async () => {
    const prisma: any = {
      hrmProjectIssue: {
        findFirst: jest.fn().mockResolvedValue({
          id: 77,
          customerId: 100,
          projectId: 12,
          title: 'Add Dark Mode',
          description: 'Support dark theme',
          priority: 'HIGH',
          dueDate: null,
          assignedToId: 5,
        }),
        update: jest.fn().mockResolvedValue({ id: 77, relatedTaskId: 301 }),
      },
      employee: { findFirst: jest.fn().mockResolvedValue({ id: 5 }) },
      hrmProjectTask: {
        create: jest.fn().mockResolvedValue({ id: 301, title: 'Add Dark Mode', relatedIssueId: 77 }),
      },
      hrmProjectAuditLog: { create: jest.fn().mockResolvedValue({ id: 1 }) },
      $transaction: jest.fn((fn: any) => fn(prisma)),
    };

    const service = new CompanyAdminService(prisma, { sendPushNotification: jest.fn() } as any);
    const task = await service.convertIssueToTask(ctx, 77, {});
    expect(task.id).toBe(301);
    expect(prisma.hrmProjectTask.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ relatedIssueId: 77, projectId: 12, customerId: 100 }),
      }),
    );
    expect(prisma.hrmProjectIssue.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 77 },
        data: expect.objectContaining({ relatedTaskId: 301, featureApprovalStatus: 'APPROVED' }),
      }),
    );
  });
});
