import { ForbiddenException } from '@nestjs/common';

export const CUSTOMER_ACCOUNT_DELETED_MESSAGE =
  'Your account has been deleted or deactivated. Please contact the administrator for assistance.';

/** Deletion-request states in which the account is already being / has been removed. */
const DELETION_IN_PROGRESS = ['APPROVED', 'PROCESSING', 'FAILED', 'COMPLETED'] as const;

const DELETED_CUSTOMER_FLAGS = [
  { isDeleted: true },
  { deletedAt: { not: null } },
  { permanentlyDeletedAt: { not: null } },
];

export function customerAccountDeletedException() {
  return new ForbiddenException({
    statusCode: 403,
    message: CUSTOMER_ACCOUNT_DELETED_MESSAGE,
    code: 'CUSTOMER_ACCOUNT_DELETED',
    error: 'Forbidden',
  });
}

export function isCustomerRecordDeleted(customer: any): boolean {
  return Boolean(customer && (customer.deletedAt || customer.isDeleted || customer.permanentlyDeletedAt));
}

function isPlatformAdmin(user: any): boolean {
  return (user?.userRoles || []).some((ur: any) => {
    const type = String(ur?.role?.type || '').toUpperCase();
    const name = String(ur?.role?.name || '').toUpperCase().replace(/[\s_]+/g, '');
    return type === 'SUPER_ADMIN' || name === 'SUPERADMIN' || name === 'SUPERADMINISTRATOR';
  });
}

/**
 * Single source of truth for "does this user belong to a deleted customer workspace?".
 *
 * The tenant is resolved the same way JwtStrategy resolves it:
 *   - employees  -> Employee.customerId (User.customerId can drift, e.g. after lead conversion)
 *   - everyone else -> User.customerId
 *   - orphan non-employee user (no link at all) -> a deleted customer with the same email/phone
 * A workspace counts as deleted when the Customer row is soft/permanently deleted OR an approved
 * account-deletion request (APPROVED / PROCESSING / FAILED / COMPLETED) exists for it, so a
 * half-finished deletion can never leave logins open. A merely PENDING request does NOT block.
 *
 * `prisma` calls are optional-chained so partially mocked clients in unit tests keep working.
 */
export async function isUserOfDeletedCustomer(prisma: any, user: any): Promise<boolean> {
  if (!user || isPlatformAdmin(user)) return false;

  const tenantId = Number(user.employee ? user.employee.customerId : user.customerId);
  const hasTenant = Number.isInteger(tenantId) && tenantId > 0;

  if (hasTenant) {
    // Reuse an already-loaded customer when it is the right tenant.
    const loaded = !user.employee && user.customer?.id === tenantId ? user.customer : null;
    if (isCustomerRecordDeleted(loaded)) return true;
    const [deletedCustomer, request] = await Promise.all([
      loaded ? null : prisma.customer?.findFirst?.({ where: { id: tenantId, OR: DELETED_CUSTOMER_FLAGS }, select: { id: true } }),
      prisma.customerDeletionRequest?.findFirst?.({ where: { customerId: tenantId, status: { in: [...DELETION_IN_PROGRESS] } }, select: { id: true } }),
    ]);
    return Boolean(deletedCustomer || request);
  }

  if (user.employee) return false;

  // Orphan account: no tenant link. Fall back to the contact details JwtStrategy also uses.
  const contact: any[] = [];
  if (user.email) contact.push({ email: { equals: String(user.email), mode: 'insensitive' } });
  if (user.phone) contact.push({ phone: String(user.phone) });
  if (!contact.length) return false;
  const match = await prisma.customer?.findFirst?.({
    where: { AND: [{ OR: DELETED_CUSTOMER_FLAGS }, { OR: contact }] },
    select: { id: true },
  });
  return Boolean(match);
}

/** Throws 403 CUSTOMER_ACCOUNT_DELETED when the user's workspace is deleted. */
export async function assertCustomerAccountActive(prisma: any, user: any): Promise<void> {
  if (await isUserOfDeletedCustomer(prisma, user)) throw customerAccountDeletedException();
}

export const CUSTOMER_LEAD_NOT_WON_MESSAGE =
  'Your account is not activated yet. Your lead must be marked as WON before you can access the Customer App.';

export function isLeadStageWon(lead: any): boolean {
  if (!lead) return false;
  const stageKey = String(lead.stage?.key || '').trim().toUpperCase();
  const stageName = String(lead.stage?.name || '').trim().toUpperCase();
  const status = String(lead.status || '').trim().toUpperCase();
  return (
    stageKey === 'WON' ||
    stageKey === 'CLOSED_WON' ||
    stageName === 'WON' ||
    stageName === 'CLOSED WON' ||
    status === 'WON'
  );
}

/**
 * Enforces that any Customer App user linked to a CRM Lead can only authenticate and
 * access protected endpoints when that Lead is in the WON stage.
 */
export async function assertCustomerLeadWon(prisma: any, user: any): Promise<void> {
  if (!user || user.employee || isPlatformAdmin(user)) return;
  if (typeof prisma?.lead?.findFirst !== 'function') return;

  let leadId: number | null =
    user.customer?.leadId != null ? Number(user.customer.leadId) : null;

  if (!leadId && user.customerId && typeof prisma?.customer?.findUnique === 'function') {
    const cust = await prisma.customer.findUnique({
      where: { id: Number(user.customerId) },
      select: { leadId: true },
    });
    leadId = cust?.leadId != null ? Number(cust.leadId) : null;
  }

  if (!leadId || !Number.isInteger(leadId) || leadId <= 0) return;

  const lead = await prisma.lead.findFirst({
    where: { id: leadId, deletedAt: null },
    select: {
      id: true,
      status: true,
      stage: { select: { key: true, name: true } },
    },
  });

  if (!lead || !isLeadStageWon(lead)) {
    throw new ForbiddenException({
      statusCode: 403,
      message: CUSTOMER_LEAD_NOT_WON_MESSAGE,
      code: 'LEAD_NOT_WON',
      error: 'Forbidden',
    });
  }
}
