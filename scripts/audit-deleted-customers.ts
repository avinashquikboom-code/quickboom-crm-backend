/**
 * Read-only audit script for soft-deleted customers (Section 9).
 * Usage: npx ts-node scripts/audit-deleted-customers.ts
 * Does NOT modify, restore, or permanently delete any records.
 */
import { PrismaClient } from '@prisma/client';

async function main() {
  const prisma = new PrismaClient();
  try {
    const softDeletedCustomers = await prisma.customer.findMany({
      where: {
        OR: [{ isDeleted: true }, { deletedAt: { not: null } }],
        permanentlyDeletedAt: null,
      },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        isActive: true,
        isDeleted: true,
        deletedAt: true,
        deletedById: true,
        deletedByName: true,
        deletionReason: true,
      },
    });

    const missingMetadata = softDeletedCustomers.filter(
      (c) => !c.isDeleted || !c.deletedAt || !c.deletedByName || !c.deletionReason,
    );

    const deletedCustomerIds = softDeletedCustomers.map((c) => c.id);

    const stillAuthenticableUsers = deletedCustomerIds.length
      ? await prisma.user.findMany({
          where: {
            customerId: { in: deletedCustomerIds },
            OR: [{ isActive: true }, { deletedAt: null }],
          },
          select: { id: true, email: true, customerId: true, isActive: true, deletedAt: true },
        })
      : [];

    const activeRefreshTokens = deletedCustomerIds.length
      ? await prisma.refreshToken.count({
          where: {
            isRevoked: false,
            expiresAt: { gt: new Date() },
            user: { customerId: { in: deletedCustomerIds } },
          },
        })
      : 0;

    const activeSubscriptions = deletedCustomerIds.length
      ? await prisma.customerSubscription.findMany({
          where: {
            customerId: { in: deletedCustomerIds },
            deletedAt: null,
            status: { in: ['ACTIVE', 'TRIAL'] },
          },
          select: { id: true, customerId: true, status: true, endDate: true },
        })
      : [];

    const visibleSchedules = deletedCustomerIds.length
      ? await prisma.monthlySchedule.findMany({
          where: {
            customerId: { in: deletedCustomerIds },
            deletedAt: null,
            status: { in: ['PENDING', 'ASSIGNED', 'SCHEDULED'] as any },
          },
          select: { id: true, customerId: true, status: true, assignedEmployeeId: true },
        })
      : [];

    console.log(
      JSON.stringify(
        {
          softDeletedCustomersCount: softDeletedCustomers.length,
          missingDeletionMetadataCount: missingMetadata.length,
          stillAuthenticableUsersCount: stillAuthenticableUsers.length,
          activeRefreshTokensCount: activeRefreshTokens,
          activeSubscriptionsOnDeletedCustomersCount: activeSubscriptions.length,
          visibleSchedulesOnDeletedCustomersCount: visibleSchedules.length,
          samples: {
            softDeletedCustomers: softDeletedCustomers.slice(0, 10),
            missingMetadata: missingMetadata.slice(0, 10),
            stillAuthenticableUsers: stillAuthenticableUsers.slice(0, 10),
            activeSubscriptions: activeSubscriptions.slice(0, 10),
            visibleSchedules: visibleSchedules.slice(0, 10),
          },
        },
        null,
        2,
      ),
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error('Audit failed:', err);
  process.exit(1);
});
