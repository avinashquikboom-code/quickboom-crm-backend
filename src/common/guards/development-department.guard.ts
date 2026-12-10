import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

export const DEV_DEPARTMENT_RESTRICTED_MESSAGE =
  'Access Restricted. This application is available only to Development Department employees.';

const ALLOWED_DEV_DEPT_KEYWORDS = [
  'DEVELOPMENT',
  'SOFTWARE_DEVELOPMENT',
  'SOFTWARE DEVELOPMENT',
  'APP_DEVELOPMENT',
  'WEB_DEVELOPMENT',
  'MOBILE_DEVELOPMENT',
  'ENGINEERING',
  'TECH_DEVELOPMENT',
  'IT_DEVELOPMENT',
];

const BLOCKED_OTHER_DEPT_KEYWORDS = [
  'HR',
  'HUMAN RESOURCE',
  'SALES',
  'MARKETING',
  'ACCOUNTS',
  'FINANCE',
  'OPERATIONS',
  'CUSTOMER SUPPORT',
  'SUPPORT',
  'BPO',
  'TELECALLER',
  'VISITOR',
];

export function isDevelopmentDepartmentRecord(dept?: { name?: string | null; code?: string | null } | null): boolean {
  if (!dept) return false;
  const rawName = String(dept.name || '').trim().toUpperCase();
  const rawCode = String(dept.code || '').trim().toUpperCase();
  if (!rawName && !rawCode) return false;

  const combined = `${rawName} ${rawCode}`.trim();
  if (rawCode === 'DEV' || rawCode === 'DEVELOPMENT') return true;
  if (BLOCKED_OTHER_DEPT_KEYWORDS.some((b) => combined.includes(b))) {
    return false;
  }
  return ALLOWED_DEV_DEPT_KEYWORDS.some((kw) => combined.includes(kw));
}

@Injectable()
export class DevelopmentDepartmentGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const user = req.user;
    if (!user || !user.id) {
      throw new UnauthorizedException('Authentication required.');
    }

    // Never trust departmentId, employeeId, or role from request body/query/headers.
    // Always derive employee & department from PostgreSQL via authenticated user.id.
    const employee = await this.prisma.employee.findFirst({
      where: { userId: Number(user.id) },
      include: {
        department: { select: { id: true, name: true, code: true } },
        designation: { select: { id: true, name: true, code: true } },
        user: { select: { id: true, isActive: true, deletedAt: true } },
      },
    });

    if (
      !employee ||
      String(employee.status || '').toUpperCase() !== 'ACTIVE' ||
      !employee.user?.isActive ||
      employee.user?.deletedAt !== null
    ) {
      throw new ForbiddenException(DEV_DEPARTMENT_RESTRICTED_MESSAGE);
    }

    if (!isDevelopmentDepartmentRecord(employee.department)) {
      throw new ForbiddenException(DEV_DEPARTMENT_RESTRICTED_MESSAGE);
    }

    req.developmentEmployee = employee;
    return true;
  }
}
