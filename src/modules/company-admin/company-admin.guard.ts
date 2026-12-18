import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';

export type WorkspaceRole = 'SUPER_ADMIN' | 'TENANT_ADMIN' | 'DEPARTMENT_HEAD';

export interface WorkspaceContext {
  userId: number;
  customerId: number | null;
  employeeId: number | null;
  departmentId: number | null;
  workspaceRole: WorkspaceRole;
  permissions: string[];
}

export const DEFAULT_TENANT_ADMIN_PERMISSIONS = [
  'dashboard.view',
  'employees.view',
  'employees.manage',
  'attendance.view',
  'attendance.manage',
  'departments.view',
  'work_sessions.view',
  'overtime.view',
  'overtime.approve',
  'overtime.reject',
  'issues.view',
  'issues.convert',
  'reports.view',
];

export function isTenantAdminRole(user: any): boolean {
  if (!user) return false;
  const role = String(user.role || '').toUpperCase().replace(/[\s_]+/g, '');
  if (['SUPERADMIN', 'CUSTOMERADMIN', 'TENANTADMIN', 'ADMIN'].includes(role)) {
    return true;
  }
  const roles: string[] = Array.isArray(user.roles)
    ? user.roles.map((r: any) => String(r).toUpperCase().replace(/[\s_]+/g, ''))
    : [];
  return roles.some((r) =>
    ['SUPERADMIN', 'CUSTOMERADMIN', 'TENANTADMIN', 'ADMIN'].includes(r),
  );
}

@Injectable()
export class CompanyAdminGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const user = req.user;
    if (!user) throw new ForbiddenException('Not authenticated');

    const isSuperAdmin =
      String(user.role || '')
        .toUpperCase()
        .replace(/[\s_]+/g, '') === 'SUPERADMIN' ||
      (Array.isArray(user.roles) &&
        user.roles.some(
          (r: any) =>
            String(r).toUpperCase().replace(/[\s_]+/g, '') === 'SUPERADMIN',
        ));

    const requestedCustomerId =
      Number(req.query?.customerId || req.headers['x-customer-id']) || null;
    const customerId: number | null = isSuperAdmin
      ? requestedCustomerId || user.customerId || user.employee?.customerId || null
      : user.customerId || user.employee?.customerId || null;

    if (!customerId && !isSuperAdmin) {
      throw new ForbiddenException(
        'No company association found on this account.',
      );
    }

    if (!isTenantAdminRole(user)) {
      const isDeptHead =
        user.employee?.isHead || user.employee?.isDepartmentHead;
      if (!isDeptHead) {
        throw new ForbiddenException(
          'Admin or Department Head authorization required.',
        );
      }
      const wsCtx: WorkspaceContext = {
        userId: user.id,
        customerId,
        employeeId: user.employee?.id ?? null,
        departmentId: user.employee?.departmentId ?? null,
        workspaceRole: 'DEPARTMENT_HEAD',
        permissions: DEFAULT_TENANT_ADMIN_PERMISSIONS.filter((p) =>
          p.startsWith('dashboard.') ||
          p.startsWith('employees.view') ||
          p.startsWith('attendance.view') ||
          p.startsWith('work_sessions.view') ||
          p.startsWith('reports.view'),
        ),
      };
      req.workspaceContext = wsCtx;
      return true;
    }

    const wsCtx: WorkspaceContext = {
      userId: user.id,
      customerId,
      employeeId: user.employee?.id ?? null,
      departmentId: null,
      workspaceRole: isSuperAdmin ? 'SUPER_ADMIN' : 'TENANT_ADMIN',
      permissions: DEFAULT_TENANT_ADMIN_PERMISSIONS,
    };
    req.workspaceContext = wsCtx;
    return true;
  }
}
