import { ForbiddenException } from '@nestjs/common';
import { isUserAdmin, isUserSuperAdmin } from './role.util';

export type PosAction = 'VIEW' | 'CREATE' | 'RECORD_PAYMENT' | 'MANAGE';

export interface PosAccessContext {
  authorized: boolean;
  reason?: string;
  isAdmin: boolean;
  employeeId: number | null;
  employeeCode: string | null;
  employeeName: string | null;
  customerId: number;
  assignedBranch: string | null;
  allowedBranches: string[];
  canAccessAllBranches: boolean;
  posRoles: string[];
  posPermissions: PosAction[];
}

const POS_MODULES = new Set(['POS', 'POINT_OF_SALE', 'ALL']);
const EXPLICIT_POS_ROLE_NAMES = new Set([
  'POS_CASHIER',
  'POS_OPERATOR',
  'POS_MANAGER',
  'CASHIER',
]);

function normalizeToken(value: unknown): string {
  return String(value ?? '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_');
}

function collectRoleNames(user: any): string[] {
  const names: string[] = [];
  if (user?.role) names.push(normalizeToken(user.role));
  if (user?.roleType) names.push(normalizeToken(user.roleType));
  if (Array.isArray(user?.roles)) {
    for (const r of user.roles) {
      if (!r) continue;
      names.push(normalizeToken(typeof r === 'string' ? r : r?.name || r?.type));
    }
  }
  if (Array.isArray(user?.userRoles)) {
    for (const ur of user.userRoles) {
      if (ur?.role?.name) names.push(normalizeToken(ur.role.name));
      if (ur?.role?.type) names.push(normalizeToken(ur.role.type));
    }
  }
  if (user?.employee?.designation?.name) {
    names.push(normalizeToken(user.employee.designation.name));
  }
  return Array.from(new Set(names.filter(Boolean)));
}

export function resolvePosAccessContext(user: any): PosAccessContext {
  const customerId =
    Number.isInteger(Number(user?.customerId)) && Number(user.customerId) > 0
      ? Number(user.customerId)
      : 1;
  const fullName =
    [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim() ||
    user?.name ||
    user?.email ||
    'POS Operator';
  const roleNames = collectRoleNames(user);

  if (isUserSuperAdmin(user) || isUserAdmin(user)) {
    return {
      authorized: true,
      isAdmin: true,
      employeeId: user?.employee?.id ? Number(user.employee.id) : null,
      employeeCode: user?.employee?.employeeCode || null,
      employeeName: fullName,
      customerId,
      assignedBranch: user?.employee?.branch ? String(user.employee.branch).trim() : null,
      allowedBranches: [],
      canAccessAllBranches: true,
      posRoles: roleNames,
      posPermissions: ['VIEW', 'CREATE', 'RECORD_PAYMENT', 'MANAGE'],
    };
  }

  const emp = user?.employee;
  if (!emp || !emp.id) {
    return {
      authorized: false,
      reason: 'POS access requires an active employee account.',
      isAdmin: false,
      employeeId: null,
      employeeCode: null,
      employeeName: fullName,
      customerId,
      assignedBranch: null,
      allowedBranches: [],
      canAccessAllBranches: false,
      posRoles: roleNames,
      posPermissions: [],
    };
  }

  if (String(emp.status || '').toUpperCase() !== 'ACTIVE') {
    return {
      authorized: false,
      reason: 'Your employee account is inactive. Please contact the administrator.',
      isAdmin: false,
      employeeId: Number(emp.id),
      employeeCode: emp.employeeCode || null,
      employeeName: fullName,
      customerId,
      assignedBranch: emp.branch ? String(emp.branch).trim() : null,
      allowedBranches: [],
      canAccessAllBranches: false,
      posRoles: roleNames,
      posPermissions: [],
    };
  }

  const grantedActions = new Set<PosAction>();
  let hasExplicitPosGrant = false;

  // 1. Role permissions (e.g. module POS / POINT_OF_SALE)
  const rawPerms: Array<{ module?: string; action?: string }> = Array.isArray(user?.permissions)
    ? user.permissions
    : [];
  for (const perm of rawPerms) {
    const mod = normalizeToken(perm?.module).replace(/^EMPLOYEE\./, '');
    const act = normalizeToken(perm?.action);
    if (!POS_MODULES.has(mod)) continue;
    hasExplicitPosGrant = true;
    if (act === 'ALL' || act === 'MANAGE') {
      grantedActions.add('VIEW');
      grantedActions.add('CREATE');
      grantedActions.add('RECORD_PAYMENT');
      grantedActions.add('MANAGE');
    } else if (act === 'VIEW' || act === 'READ') {
      grantedActions.add('VIEW');
    } else if (act === 'CREATE' || act === 'EDIT' || act === 'SEND') {
      grantedActions.add('VIEW');
      grantedActions.add('CREATE');
    } else if (act === 'RECORD_PAYMENT' || act === 'PAYMENT') {
      grantedActions.add('VIEW');
      grantedActions.add('RECORD_PAYMENT');
    }
  }

  // 2. EmployeeModuleOverride explicit POS enablement/denial (moduleKey + override: ALLOW/DENY)
  const overrides = Array.isArray(emp.employeeModuleOverrides) ? emp.employeeModuleOverrides : [];
  let explicitlyDenied = false;
  for (const ov of overrides) {
    const rawKey = normalizeToken(ov?.moduleKey || ov?.module);
    const [modPart, actPart] = rawKey.split(':');
    const overrideVal = normalizeToken(ov?.override);
    const isPosKey = POS_MODULES.has(modPart);
    if (!isPosKey) continue;

    if (overrideVal === 'DENY' || ov?.enabled === false) {
      if (!actPart || actPart === 'VIEW') {
        explicitlyDenied = true;
      }
      continue;
    }

    if (overrideVal === 'ALLOW' || ov?.enabled === true) {
      hasExplicitPosGrant = true;
      if (!actPart || actPart === 'VIEW') {
        grantedActions.add('VIEW');
        grantedActions.add('CREATE');
        grantedActions.add('RECORD_PAYMENT');
      } else if (actPart === 'CREATE' || actPart === 'EDIT') {
        grantedActions.add('VIEW');
        grantedActions.add('CREATE');
      } else if (actPart === 'RECORD_PAYMENT' || actPart === 'PAYMENT') {
        grantedActions.add('VIEW');
        grantedActions.add('RECORD_PAYMENT');
      } else if (actPart === 'MANAGE' || actPart === 'ALL') {
        grantedActions.add('VIEW');
        grantedActions.add('CREATE');
        grantedActions.add('RECORD_PAYMENT');
        grantedActions.add('MANAGE');
      }
    }
  }

  // 3. Dedicated POS role names (POS_CASHIER, POS_OPERATOR, POS_MANAGER)
  // Note: STORE_MANAGER alone does NOT grant POS access unless explicit POS permission/override is granted.
  const matchedPosRoles = roleNames.filter((r) => EXPLICIT_POS_ROLE_NAMES.has(r));
  if (!explicitlyDenied && matchedPosRoles.length > 0) {
    hasExplicitPosGrant = true;
    grantedActions.add('VIEW');
    grantedActions.add('CREATE');
    grantedActions.add('RECORD_PAYMENT');
    if (matchedPosRoles.includes('POS_MANAGER')) {
      grantedActions.add('MANAGE');
    }
  }

  if (explicitlyDenied || !hasExplicitPosGrant || !grantedActions.has('VIEW')) {
    return {
      authorized: false,
      reason: 'Access restricted. Your account does not have POS terminal permission.',
      isAdmin: false,
      employeeId: Number(emp.id),
      employeeCode: emp.employeeCode || null,
      employeeName: fullName,
      customerId,
      assignedBranch: emp.branch ? String(emp.branch).trim() : null,
      allowedBranches: [],
      canAccessAllBranches: false,
      posRoles: roleNames,
      posPermissions: [],
    };
  }

  const assignedBranch = emp.branch ? String(emp.branch).trim() : null;
  const canAccessAllBranches = grantedActions.has('MANAGE');
  if (!assignedBranch && !canAccessAllBranches) {
    return {
      authorized: false,
      reason: 'No POS store/branch is assigned to your employee profile.',
      isAdmin: false,
      employeeId: Number(emp.id),
      employeeCode: emp.employeeCode || null,
      employeeName: fullName,
      customerId,
      assignedBranch: null,
      allowedBranches: [],
      canAccessAllBranches: false,
      posRoles: roleNames,
      posPermissions: Array.from(grantedActions),
    };
  }

  return {
    authorized: true,
    isAdmin: false,
    employeeId: Number(emp.id),
    employeeCode: emp.employeeCode || null,
    employeeName:
      [emp.firstName, emp.lastName].filter(Boolean).join(' ').trim() || fullName,
    customerId: Number(emp.customerId || customerId),
    assignedBranch,
    allowedBranches: assignedBranch ? [assignedBranch] : [],
    canAccessAllBranches,
    posRoles: roleNames,
    posPermissions: Array.from(grantedActions),
  };
}

export function assertPosScopeAccess(user: any, action: PosAction = 'VIEW'): PosAccessContext {
  const ctx = resolvePosAccessContext(user);
  if (!ctx.authorized) {
    throw new ForbiddenException(ctx.reason || 'You are not authorized to access Point of Sale.');
  }
  if (!ctx.isAdmin && !ctx.posPermissions.includes(action)) {
    throw new ForbiddenException(`POS permission "${action}" is required for this operation.`);
  }
  return ctx;
}
