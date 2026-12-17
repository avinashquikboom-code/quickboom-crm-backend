import { InvoiceStatus, SubscriptionStatus } from '@prisma/client';
import { cancelUnstartedWorkForSubscriptions } from '../../common/utils/subscription-work-lifecycle.util';

export interface GlobalPurchaseDeleteResult {
  deletedCount: number;
  deletedIds: number[];
  cancelledSubscriptionIds: number[];
  cancelledWorkCount: number;
}

/**
 * Canonical global soft-deletion for purchases/invoices.
 *
 * - Soft-deletes & cancels the Invoice (`deletedAt`, `status = CANCELLED`, `orderStatus = CANCELLED`,
 *   clears `nextBillingDate` / `nextInstallmentDate`).
 * - Preserves immutable `InvoicePayment` audit rows untouched.
 * - Soft-deletes linked `PaymentHistory` rows (`deletedAt`) without altering financial amounts/statuses,
 *   so Customer App Orders/Payments/Dashboard and Admin summaries exclude the deleted purchase.
 * - For any linked `CustomerSubscription` that has no other active (`deletedAt: null`) invoice:
 *   soft-deletes & cancels the subscription, soft-deletes its installments, and cancels unstarted Work/calendar tasks.
 * - Records an `AuditLog` entry per deleted invoice with actor, timestamp, and reason.
 */
export async function softDeletePurchasesGlobal(
  prisma: any,
  rawIds: Array<number | string>,
  user: any,
  options: { module?: string; reason?: string } = {},
): Promise<GlobalPurchaseDeleteResult> {
  const ids = Array.from(
    new Set(
      (Array.isArray(rawIds) ? rawIds : [])
        .map((v) => Number(v))
        .filter((n) => Number.isInteger(n) && n > 0),
    ),
  );
  if (ids.length === 0) {
    return {
      deletedCount: 0,
      deletedIds: [],
      cancelledSubscriptionIds: [],
      cancelledWorkCount: 0,
    };
  }

  const now = new Date();
  const actorId = user?.id ? Number(user.id) : null;
  const actorName =
    String(user?.name || user?.email || '').trim() ||
    (actorId ? `User #${actorId}` : 'Admin');
  const reason = String(options.reason || '').trim() || 'Deleted by admin';
  const moduleName = options.module || 'POS';

  return prisma.$transaction(async (tx: any) => {
    const invoices: any[] = await tx.invoice.findMany({
      where: { id: { in: ids }, deletedAt: null },
      include: {
        payments: {
          select: { id: true, paymentHistoryId: true },
        },
      },
    });

    if (invoices.length === 0) {
      return {
        deletedCount: 0,
        deletedIds: [],
        cancelledSubscriptionIds: [],
        cancelledWorkCount: 0,
      };
    }

    const foundIds = invoices.map((inv) => inv.id);
    const invoiceNos = invoices
      .map((inv) => inv.invoiceNo)
      .filter((n): n is string => Boolean(n));
    const customerIds = Array.from(
      new Set(invoices.map((inv) => Number(inv.customerId)).filter((n) => n > 0)),
    );

    await tx.invoice.updateMany({
      where: { id: { in: foundIds }, deletedAt: null },
      data: {
        deletedAt: now,
        status: InvoiceStatus.CANCELLED,
        orderStatus: 'CANCELLED',
        nextBillingDate: null,
        nextBillingAmount: null,
        nextInstallmentDate: null,
        nextInstallmentAmount: null,
      },
    });

    // Determine linked subscriptions that no longer have any active invoice.
    const candidateSubIds = Array.from(
      new Set(
        invoices
          .map((inv) => Number(inv.subscriptionId))
          .filter((n) => Number.isInteger(n) && n > 0),
      ),
    );

    let orphanSubIds: number[] = [];
    if (candidateSubIds.length > 0) {
      const remainingActiveInvoices: Array<{ subscriptionId: number | null }> =
        await tx.invoice.findMany({
          where: {
            subscriptionId: { in: candidateSubIds },
            deletedAt: null,
          },
          select: { subscriptionId: true },
        });
      const stillReferenced = new Set(
        remainingActiveInvoices
          .map((r) => Number(r.subscriptionId))
          .filter((n) => n > 0),
      );
      orphanSubIds = candidateSubIds.filter((id) => !stillReferenced.has(id));
    }

    // Soft-delete linked PaymentHistory rows (retains audit record in DB, hides from active lists).
    const directPaymentHistoryIds = Array.from(
      new Set(
        invoices
          .flatMap((inv) => inv.payments || [])
          .map((p: any) => Number(p.paymentHistoryId))
          .filter((n) => Number.isInteger(n) && n > 0),
      ),
    );

    const paymentHistoryOr: any[] = [];
    if (directPaymentHistoryIds.length > 0) {
      paymentHistoryOr.push({ id: { in: directPaymentHistoryIds } });
    }
    if (invoiceNos.length > 0 && customerIds.length > 0) {
      paymentHistoryOr.push({
        customerId: { in: customerIds },
        orderNumber: { in: invoiceNos },
      });
      paymentHistoryOr.push({
        customerId: { in: customerIds },
        invoiceUrl: { in: invoiceNos },
      });
    }
    if (orphanSubIds.length > 0) {
      paymentHistoryOr.push({ subscriptionId: { in: orphanSubIds } });
    }

    if (paymentHistoryOr.length > 0 && tx.paymentHistory?.updateMany) {
      await tx.paymentHistory.updateMany({
        where: {
          deletedAt: null,
          OR: paymentHistoryOr,
        },
        data: {
          deletedAt: now,
          updatedAt: now,
        },
      });
    }

    let cancelledWorkCount = 0;
    if (orphanSubIds.length > 0) {
      await tx.customerSubscription?.updateMany?.({
        where: { id: { in: orphanSubIds }, deletedAt: null },
        data: {
          deletedAt: now,
          status: SubscriptionStatus.CANCELED,
          autoRenew: false,
        },
      });

      await tx.subscriptionInstallment?.updateMany?.({
        where: { subscriptionId: { in: orphanSubIds }, deletedAt: null },
        data: { deletedAt: now },
      });

      cancelledWorkCount = await cancelUnstartedWorkForSubscriptions(
        tx,
        orphanSubIds,
      );
    }

    if (tx.auditLog?.create) {
      for (const inv of invoices) {
        try {
          await tx.auditLog.create({
            data: {
              customerId: inv.customerId,
              userId: actorId,
              userName: actorName,
              action: 'PURCHASE_DELETED',
              module: moduleName,
              entityType: 'Invoice',
              entityId: String(inv.id),
              details: {
                invoiceId: inv.id,
                invoiceNo: inv.invoiceNo,
                totalAmount: inv.totalAmount,
                paidAmount: inv.paidAmount,
                balanceAmount: inv.balanceAmount,
                subscriptionId: inv.subscriptionId ?? null,
                reason,
                deletedAt: now.toISOString(),
                deletedBy: actorName,
              },
            },
          });
        } catch (_) {}
      }
    }

    return {
      deletedCount: foundIds.length,
      deletedIds: foundIds,
      cancelledSubscriptionIds: orphanSubIds,
      cancelledWorkCount,
    };
  });
}
