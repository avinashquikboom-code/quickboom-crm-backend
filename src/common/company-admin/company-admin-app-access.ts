import { ForbiddenException } from '@nestjs/common';

export type CompanyAdminAppCategory = 'COMPANY_ADMIN' | 'SUPER_ADMIN' | 'AUTHORIZED_EMPLOYEE' | 'NONE';

export const COMPANY_ADMIN_ACCESS_RESTRICTED_TITLE = 'Access Restricted';

export const COMPANY_ADMIN_ACCESS_RESTRICTED_MESSAGE =
  'Your account is not authorized to access the QB Suite Company Admin application.\n\n' +
  'Company Admin access is available to authorized administrators only.\n\n' +
  'Please contact your administrator if you believe this is a mistake.';

export function isCompanyAdminAppHeader(value?: string | string[]): boolean {
  const header = Array.isArray(value) ? value[0] : value;
  return String(header || '').trim().toLowerCase() === 'company_admin';
}

function isCompanyAdminRoleRecord(role?: { name?: string | null; type?: string | null } | null): boolean {
  if (!role) return false;
  const rType = String(role.type || '').trim().toUpperCase();
  const rName = String(role.name || '')
    .trim()
    .toUpperCase()
    .replace(/[\s_-]+/g, '');
  return (
    rType === 'COMPANY_ADMIN' ||
    rType === 'CUSTOMER_ADMIN' ||
    rType === 'TENANT_ADMIN' ||
    rName === 'COMPANYADMIN' ||
    rName === 'COMPANYADMINISTRATOR' ||
    rName === 'CUSTOMERADMIN' ||
    rName === 'TENANTADMIN'
  );
}

function isSuperAdminRoleRecord(role?: { name?: string | null; type?: string | null } | null): boolean {
  if (!role) return false;
  const rType = String(role.type || '').trim().toUpperCase();
  const rName = String(role.name || '')
    .trim()
    .toUpperCase()
    .replace(/[\s_-]+/g, '');
  return (
    rType === 'SUPER_ADMIN' ||
    rName === 'SUPERADMIN' ||
    rName === 'SUPERADMINISTRATOR'
  );
}

export function classifyCompanyAdminAccess(params: {
  userRole?: string;
  roleType?: string;
  userRoles?: Array<{ role?: { name?: string; type?: string } }>;
  employeeModuleOverrides?: Array<{ moduleKey?: string; override?: string }>;
}): CompanyAdminAppCategory {
  const { userRole, roleType, userRoles, employeeModuleOverrides } = params;
  const upperRole = String(userRole || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  const upperRoleType = String(roleType || '').trim().toUpperCase().replace(/[\s-]+/g, '_');

  if (upperRole === 'SUPER_ADMIN' || upperRoleType === 'SUPER_ADMIN') {
    return 'SUPER_ADMIN';
  }

  if (
    upperRole === 'COMPANY_ADMIN' ||
    upperRoleType === 'COMPANY_ADMIN' ||
    upperRole === 'CUSTOMER_ADMIN' ||
    upperRoleType === 'CUSTOMER_ADMIN' ||
    upperRole === 'TENANT_ADMIN' ||
    upperRoleType === 'TENANT_ADMIN'
  ) {
    return 'COMPANY_ADMIN';
  }

  const roles = Array.isArray(userRoles) ? userRoles : [];
  if (roles.some((ur) => isSuperAdminRoleRecord(ur?.role))) {
    return 'SUPER_ADMIN';
  }
  if (roles.some((ur) => isCompanyAdminRoleRecord(ur?.role))) {
    return 'COMPANY_ADMIN';
  }

  const overrides = Array.isArray(employeeModuleOverrides) ? employeeModuleOverrides : [];
  const hasOverride = overrides.some((o) => {
    const key = String(o?.moduleKey || '').toUpperCase().replace(/[.:-]/g, '_');
    return (
      (key === 'COMPANY_ADMIN' || key === 'COMPANY_ADMIN_APP') &&
      (String(o?.override || '').toUpperCase() === 'ALLOW' ||
        String(o?.override || '').toUpperCase() === 'GRANTED')
    );
  });
  if (hasOverride) return 'AUTHORIZED_EMPLOYEE';

  return 'NONE';
}

export async function assertCompanyAdminAppAccess(
  prisma: any,
  user: any,
): Promise<CompanyAdminAppCategory> {
  const userRole = String(user?.role || '').toUpperCase();
  const roleType = String(user?.roleType || '').toUpperCase();
  let userRoles = Array.isArray(user?.userRoles) ? user.userRoles : [];

  const userId = Number(user?.id || user?.sub);
  if (userRoles.length === 0 && prisma?.userRole?.findMany && Number.isInteger(userId) && userId > 0) {
    userRoles = await prisma.userRole
      .findMany({
        where: { userId },
        include: { role: true },
      })
      .catch(() => []);
  }

  let employee = user?.employee;
  if (prisma?.employee?.findFirst) {
    const employeeId = Number(user?.employee?.id || user?.employeeId);
    if (
      (Number.isInteger(employeeId) && employeeId > 0) ||
      (Number.isInteger(userId) && userId > 0)
    ) {
      const loaded = await prisma.employee
        .findFirst({
          where: {
            OR: [
              ...(Number.isInteger(employeeId) && employeeId > 0 ? [{ id: employeeId }] : []),
              ...(Number.isInteger(userId) && userId > 0 ? [{ userId }] : []),
            ],
          },
          include: {
            employeeModuleOverrides: true,
          },
        })
        .catch(() => null);
      if (loaded) employee = loaded;
    }
  }

  const overrides = Array.isArray(employee?.employeeModuleOverrides)
    ? employee.employeeModuleOverrides
    : [];

  const category = classifyCompanyAdminAccess({
    userRole,
    roleType,
    userRoles,
    employeeModuleOverrides: overrides,
  });

  if (category === 'NONE') {
    throw new ForbiddenException({
      statusCode: 403,
      error: COMPANY_ADMIN_ACCESS_RESTRICTED_TITLE,
      message: COMPANY_ADMIN_ACCESS_RESTRICTED_MESSAGE,
    });
  }

  if (employee && employee.status !== 'ACTIVE') {
    throw new ForbiddenException({
      statusCode: 403,
      error: COMPANY_ADMIN_ACCESS_RESTRICTED_TITLE,
      message: 'Your employee account is no longer active.',
    });
  }

  return category;
}
