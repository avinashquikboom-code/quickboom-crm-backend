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
