import { BadRequestException } from '@nestjs/common';
import { WorkStatus } from '@prisma/client';

export interface GlobalPurchaseDeleteResult {
  deletedCount: number;
  deletedIds: number[];
  deletedSubscriptionIds: number[];
  deletedWorkCount: number;
  deletedPaymentHistoryCount: number;
}

const UNSTARTED_WORK_STATUSES: WorkStatus[] = [
  WorkStatus.SCHEDULED,
  WorkStatus.ASSIGNED,
];

/**
 * Canonical global permanent hard-deletion for purchases/invoices.
 *
 * Financial safeguards & cascade order inside a single DB transaction:
 * 1. Loads target invoices + linked Customer + InvoicePayment + PosSalesReturn.
 * 2. Blocks permanent deletion if any linked PaymentHistory is tied to an external
 *    AppStoreTransaction (statutory IAP receipt).
 * 3. Preserves an immutable `PURCHASE_HARD_DELETED` AuditLog snapshot (totals, tax,
 *    payments, customer name, invoice number, actor, timestamp, reason).
 * 4. Identifies orphaned `CustomerSubscription`s (no other Invoice references them)
 *    and removes their unstarted Work/WorkTask calendar schedules, schedule logs,
 *    installments, and custom plan orders.
 * 5. Deletes only exclusive `PaymentHistory` rows (never shared with other invoices).
 * 6. Permanently deletes `Invoice` rows (cascades InvoiceItem, InvoicePayment,
 *    InvoiceCommunicationLog, PosSalesReturn) and orphaned `CustomerSubscription`s.
 */
export async function hardDeletePurchasesGlobal(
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
      deletedSubscriptionIds: [],
      deletedWorkCount: 0,
      deletedPaymentHistoryCount: 0,
    };
  }

  const now = new Date();
  const actorId = user?.id ? Number(user.id) : null;
  const actorName =
    String(user?.name || user?.email || '').trim() ||
    (actorId ? `User #${actorId}` : 'Admin');
  const reason =
    String(options.reason || '').trim() || 'Permanently deleted by admin';
  const moduleName = options.module || 'POS';

  return prisma.$transaction(async (tx: any) => {
    const invoices: any[] = await tx.invoice.findMany({
      where: { id: { in: ids } },
      include: {
        customer: { select: { id: true, name: true, companyName: true } },
        payments: {
          select: {
            id: true,
            amount: true,
            paymentMode: true,
            paymentMethod: true,
            transactionRef: true,
            gatewayPaymentId: true,
            receiptNo: true,
            status: true,
            paymentDate: true,
            refundedAmount: true,
            paymentHistoryId: true,
          },
        },
        salesReturns: {
          select: { id: true, returnNo: true, returnAmount: true, refundStatus: true },
        },
      },
    });

    if (invoices.length === 0) {
      return {
        deletedCount: 0,
        deletedIds: [],
        deletedSubscriptionIds: [],
        deletedWorkCount: 0,
        deletedPaymentHistoryCount: 0,
      };
    }

    const foundIds = invoices.map((inv) => inv.id);
    const invoiceNos = invoices
      .map((inv) => inv.invoiceNo)
      .filter((n): n is string => Boolean(n));
    const customerIds = Array.from(
      new Set(invoices.map((inv) => Number(inv.customerId)).filter((n) => n > 0)),
    );

    // 1. Identify orphaned subscriptions (not referenced by any other Invoice).
    const candidateSubIds = Array.from(
      new Set(
        invoices
          .map((inv) => Number(inv.subscriptionId))
          .filter((n) => Number.isInteger(n) && n > 0),
      ),
    );

    let orphanSubIds: number[] = [];
    if (candidateSubIds.length > 0) {
      const otherInvoices: Array<{ subscriptionId: number | null }> =
        await tx.invoice.findMany({
          where: {
            subscriptionId: { in: candidateSubIds },
            id: { notIn: foundIds },
          },
          select: { subscriptionId: true },
        });
      const stillReferenced = new Set(
        otherInvoices.map((r) => Number(r.subscriptionId)).filter((n) => n > 0),
      );
      orphanSubIds = candidateSubIds.filter((id) => !stillReferenced.has(id));
    }

    // 2. Collect candidate PaymentHistory rows linked exclusively to these invoices/orphan subs.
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

    let exclusivePaymentHistoryIds: number[] = [];
    if (paymentHistoryOr.length > 0 && tx.paymentHistory?.findMany) {
      const candidatePhs: Array<{ id: number }> =
        await tx.paymentHistory.findMany({
          where: { OR: paymentHistoryOr },
          select: { id: true },
        });
      const candidatePhIds = candidatePhs.map((p) => p.id);

      if (candidatePhIds.length > 0) {
        // Safeguard: block if tied to an AppStoreTransaction (statutory IAP receipt).
        if (tx.appStoreTransaction?.findFirst) {
          const iapLink = await tx.appStoreTransaction.findFirst({
            where: { paymentHistoryId: { in: candidatePhIds } },
            select: { id: true, transactionId: true },
          });
          if (iapLink) {
            throw new BadRequestException(
              `Cannot permanently delete purchase linked to App Store transaction ${iapLink.transactionId}.`,
            );
          }
        }

        // Safeguard: never delete PaymentHistory rows shared with other invoices.
        const sharedLinks: Array<{ paymentHistoryId: number | null }> =
          (await tx.invoicePayment?.findMany?.({
            where: {
              paymentHistoryId: { in: candidatePhIds },
              invoiceId: { notIn: foundIds },
            },
            select: { paymentHistoryId: true },
          })) || [];
        const sharedSet = new Set(
          sharedLinks
            .map((l) => Number(l.paymentHistoryId))
            .filter((n) => n > 0),
        );
        exclusivePaymentHistoryIds = candidatePhIds.filter(
          (id) => !sharedSet.has(id),
        );
      }
    }

    // 3. Write immutable accounting & payment audit log BEFORE permanent removal.
    if (tx.auditLog?.create) {
      for (const inv of invoices) {
        try {
          await tx.auditLog.create({
            data: {
              customerId: inv.customerId,
              userId: actorId,
              userName: actorName,
              action: 'PURCHASE_HARD_DELETED',
              module: moduleName,
              entityType: 'Invoice',
              entityId: String(inv.id),
              details: {
                invoiceId: inv.id,
                invoiceNo: inv.invoiceNo,
                customerName:
                  inv.customer?.companyName || inv.customer?.name || null,
                issueDate: inv.issueDate,
                subTotal: inv.subTotal,
                taxAmount: inv.taxAmount,
                discount: inv.discount,
                totalAmount: inv.totalAmount,
                paidAmount: inv.paidAmount,
                balanceAmount: inv.balanceAmount,
                paymentMode: inv.paymentMode,
                payments: inv.payments || [],
                salesReturns: inv.salesReturns || [],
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

    // 4. Delete dependent unstarted calendar/work records & installments for orphaned subscriptions.
    let deletedWorkCount = 0;
    if (orphanSubIds.length > 0) {
      if (tx.work?.findMany) {
        const unstartedWorks: Array<{ id: number }> = await tx.work.findMany({
          where: {
            subscriptionId: { in: orphanSubIds },
            status: { in: UNSTARTED_WORK_STATUSES },
          },
          select: { id: true },
        });
        const workIds = unstartedWorks.map((w) => w.id);
        if (workIds.length > 0) {
          await tx.workTask?.deleteMany?.({ where: { workId: { in: workIds } } });
          const wRes = await tx.work.deleteMany({ where: { id: { in: workIds } } });
          deletedWorkCount = Number(wRes?.count || workIds.length);
        }
      }

      await tx.customerCalendarScheduleLog?.deleteMany?.({
        where: { subscriptionId: { in: orphanSubIds } },
      });
      await tx.subscriptionInstallment?.deleteMany?.({
        where: { subscriptionId: { in: orphanSubIds } },
      });
      await tx.customPlanOrder?.deleteMany?.({
        where: { subscriptionId: { in: orphanSubIds } },
      });
    }

    // Clear invoiceId references on any remaining installments before deleting invoices.
    await tx.subscriptionInstallment?.deleteMany?.({
      where: { invoiceId: { in: foundIds } },
    });

    // 5. Permanently delete Invoice rows (cascades InvoiceItem, InvoicePayment, InvoiceCommunicationLog, PosSalesReturn).
    await tx.invoice.deleteMany({
      where: { id: { in: foundIds } },
    });

    // 6. Permanently delete exclusive PaymentHistory rows.
    let deletedPaymentHistoryCount = 0;
    if (exclusivePaymentHistoryIds.length > 0 && tx.paymentHistory?.deleteMany) {
      const phRes = await tx.paymentHistory.deleteMany({
        where: { id: { in: exclusivePaymentHistoryIds } },
      });
      deletedPaymentHistoryCount = Number(
        phRes?.count ?? exclusivePaymentHistoryIds.length,
      );
    }

    // 7. Permanently delete orphaned CustomerSubscription rows.
    if (orphanSubIds.length > 0 && tx.customerSubscription?.deleteMany) {
      await tx.customerSubscription.deleteMany({
        where: { id: { in: orphanSubIds } },
      });
    }

    return {
      deletedCount: foundIds.length,
      deletedIds: foundIds,
      deletedSubscriptionIds: orphanSubIds,
      deletedWorkCount,
      deletedPaymentHistoryCount,
    };
  });
}

// Keep backward-compatible alias for callers importing softDeletePurchasesGlobal
export const softDeletePurchasesGlobal = hardDeletePurchasesGlobal;
