import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RoleType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { isUserSuperAdmin } from '../../common/utils/role.util';

export type WorkspaceRole =
  | 'SUPER_ADMIN'
  | 'COMPANY_ADMIN'
  | 'DEPARTMENT_HEAD'
  | 'TEAM_LEAD'
  | 'DEVELOPER';

export interface WorkspaceContext {
  userId: number;
  customerId: number;
  workspaceRole: WorkspaceRole;
  employeeId: number | null;
  departmentId: number | null;
  permissions: string[];
  isSuperAdmin: boolean;
}

export const WORKSPACE_PERMISSIONS_KEY = 'workspace_permissions';
export const RequireWorkspacePermissions = (...permissions: string[]) =>
  SetMetadata(WORKSPACE_PERMISSIONS_KEY, permissions);

const DEFAULT_COMPANY_ADMIN_PERMISSIONS = [
  'dashboard:view',
  'employees:view',
  'employees:assign',
  'teams:view',
  'teams:manage',
  'projects:view',
  'projects:manage',
  'tasks:view',
  'tasks:manage',
  'issues:view',
  'issues:manage',
  'attendance:view',
  'work_sessions:view',
  'overtime:view',
  'overtime:approve',
  'reports:view',
  'files:view',
  'files:share',
  'chat:access',
];

const DEFAULT_DEPARTMENT_HEAD_PERMISSIONS = [
  'dashboard:view',
  'employees:view',
  'employees:assign',
  'teams:view',
  'teams:manage',
  'projects:view',
  'projects:manage',
  'tasks:view',
  'tasks:manage',
  'issues:view',
  'issues:manage',
  'attendance:view',
  'work_sessions:view',
  'overtime:view',
  'reports:view',
  'files:view',
  'chat:access',
];

@Injectable()
export class CompanyAdminGuard implements CanActivate {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const jwtUser = req.user;
    if (!jwtUser || !jwtUser.id) {
      throw new UnauthorizedException('Authentication required.');
    }

    const userId = Number(jwtUser.id);
    const dbUser = await this.prisma.user.findFirst({
      where: { id: userId, isActive: true, deletedAt: null },
      include: {
        userRoles: {
          include: {
            role: {
              include: {
                rolePermissions: {
                  include: { permission: true },
                },
              },
            },
          },
        },
        employee: {
          include: {
            department: { select: { id: true, name: true, code: true } },
            designation: { select: { id: true, name: true, code: true } },
            ledTeams: { where: { isActive: true }, select: { id: true } },
          },
        },
      },
    });

    if (!dbUser) {
      throw new UnauthorizedException('User account is inactive or does not exist.');
    }

    const isSuper = isUserSuperAdmin({
      ...jwtUser,
      userRoles: dbUser.userRoles,
    });

    const roleNamesAndTypes = dbUser.userRoles.flatMap((ur) => [
      String(ur.role?.type || '').toUpperCase(),
      String(ur.role?.name || '').toUpperCase().replace(/[\s_-]+/g, ''),
    ]);

    const isCompanyAdminRole =
      !isSuper &&
      (roleNamesAndTypes.includes(RoleType.CUSTOMER_ADMIN) ||
        roleNamesAndTypes.includes(RoleType.TENANT_ADMIN) ||
        roleNamesAndTypes.includes('COMPANYADMIN') ||
        roleNamesAndTypes.includes('CUSTOMERADMIN') ||
        roleNamesAndTypes.includes('TENANTADMIN') ||
        String(jwtUser.role || '').toUpperCase() === 'COMPANY_ADMIN');

    const emp = dbUser.employee;
    const isDeptHead =
      !isSuper &&
      !isCompanyAdminRole &&
      (roleNamesAndTypes.includes('DEPARTMENTHEAD') ||
        roleNamesAndTypes.includes('DEVELOPMENTHEAD') ||
        String(emp?.designation?.name || '')
          .toUpperCase()
          .includes('HEAD'));

    const isTeamLead =
      !isSuper &&
      !isCompanyAdminRole &&
      !isDeptHead &&
      ((emp?.ledTeams?.length || 0) > 0 ||
        String(emp?.designation?.name || '')
          .toUpperCase()
          .includes('LEAD'));

    let workspaceRole: WorkspaceRole = 'DEVELOPER';
    if (isSuper) workspaceRole = 'SUPER_ADMIN';
    else if (isCompanyAdminRole) workspaceRole = 'COMPANY_ADMIN';
    else if (isDeptHead) workspaceRole = 'DEPARTMENT_HEAD';
    else if (isTeamLead) workspaceRole = 'TEAM_LEAD';

    if (
      workspaceRole !== 'SUPER_ADMIN' &&
      workspaceRole !== 'COMPANY_ADMIN' &&
      workspaceRole !== 'DEPARTMENT_HEAD'
    ) {
      throw new ForbiddenException(
        'Access denied. Company Admin or Department Head authorization required.',
      );
    }

    const customerId = Number(dbUser.customerId || emp?.customerId || 0);
    if (!customerId) {
      throw new ForbiddenException('No company workspace is associated with this account.');
    }

    // Build configurable permissions from RolePermission + EmployeeModuleOverride
    const dbPermSet = new Set<string>();
    for (const ur of dbUser.userRoles) {
      for (const rp of ur.role?.rolePermissions || []) {
        if (rp.permission) {
          dbPermSet.add(`${rp.permission.module}:${rp.permission.action}`);
        }
      }
    }
    const basePerms =
      workspaceRole === 'DEPARTMENT_HEAD'
        ? DEFAULT_DEPARTMENT_HEAD_PERMISSIONS
        : DEFAULT_COMPANY_ADMIN_PERMISSIONS;
    const effectiveSet = new Set<string>([...basePerms, ...dbPermSet]);

    const requiredPerms =
      this.reflector.getAllAndOverride<string[]>(WORKSPACE_PERMISSIONS_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) || [];

    if (!isSuper && requiredPerms.length > 0) {
      const missing = requiredPerms.filter((p) => !effectiveSet.has(p));
      if (missing.length > 0) {
        throw new ForbiddenException(
          `Missing required permission(s): ${missing.join(', ')}`,
        );
      }
    }

    req.workspaceContext = {
      userId,
      customerId,
      workspaceRole,
      employeeId: emp?.id || null,
      departmentId: workspaceRole === 'DEPARTMENT_HEAD' ? emp?.departmentId || null : null,
      permissions: Array.from(effectiveSet),
      isSuperAdmin: isSuper,
    } satisfies WorkspaceContext;

    return true;
  }
}
