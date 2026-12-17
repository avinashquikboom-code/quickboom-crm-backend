import { BadRequestException, Logger } from '@nestjs/common';
import { removeSubscriptionDependents } from '../subscription/subscription-purge.util';

const logger = new Logger('PurchaseDeletion');

/** True when invoice notes carry exactly this order reference ("Order: <ref>"), not a longer one. */
function orderRefInNotes(notes: string, ref: string): boolean {
  const escaped = ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`Order: ${escaped}(?![A-Za-z0-9_-])`).test(notes);
}

/**
 * Invoice number the reconciler derives for a PaymentHistory row. Shared with
 * InvoiceService.reconcileCustomerInvoices so deletion finds exactly the payment rows that
 * reconciliation would otherwise turn back into the deleted invoice.
 */
export function resolveExpectedInvoiceNo(ph: {
  id: number;
  orderNumber?: string | null;
  invoiceUrl?: string | null;
  createdAt: Date;
}): string {
  if (ph.orderNumber?.startsWith('INV-')) return ph.orderNumber;
  if (ph.invoiceUrl?.startsWith('INV-')) return ph.invoiceUrl;
  if (ph.orderNumber && ph.orderNumber.startsWith('#QB-')) {
    return ph.orderNumber.replace('#QB-', 'INV-2026-');
  }
  return `INV-${new Date(ph.createdAt).getFullYear()}-${String(ph.id).padStart(6, '0')}`;
}

export interface GlobalPurchaseDeleteResult {
  deletedCount: number;
  deletedIds: number[];
  deletedSubscriptionIds: number[];
  deletedWorkCount: number;
  deletedPaymentHistoryCount: number;
}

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
 * 5. Soft-deletes (deletedAt) only exclusive `PaymentHistory` rows (never shared with other
 *    invoices). The transaction rows are retained for accounting/refund evidence but vanish from
 *    customer Orders / Purchase History and can no longer be reconciled back into an invoice.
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

  try {
    return await prisma.$transaction(async (tx: any) => {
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
            select: {
              id: true,
              returnNo: true,
              returnAmount: true,
              refundStatus: true,
            },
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
        new Set(
          invoices.map((inv) => Number(inv.customerId)).filter((n) => n > 0),
        ),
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
          otherInvoices
            .map((r) => Number(r.subscriptionId))
            .filter((n) => n > 0),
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
            where: { OR: paymentHistoryOr, deletedAt: null },
            select: { id: true },
          });
        const candidatePhIdSet = new Set<number>(candidatePhs.map((p) => p.id));

        // Purchase History rows are PaymentHistory, and the reconciler derives an invoice number for
        // them (e.g. "#QB-X" -> "INV-2026-X"). Match on that derived number too (and on the order
        // reference stored in the invoice notes), otherwise the order stays listed in the customer
        // app and reconciliation would recreate the invoice that was just deleted.
        if (customerIds.length > 0) {
          const invoiceNoSet = new Set(invoiceNos);
          const customerPhs: Array<any> =
            (await tx.paymentHistory.findMany({
              where: { customerId: { in: customerIds }, deletedAt: null },
              select: {
                id: true,
                customerId: true,
                orderNumber: true,
                invoiceUrl: true,
                createdAt: true,
              },
            })) || [];
          for (const ph of customerPhs) {
            if (!ph?.createdAt) continue;
            const derived = resolveExpectedInvoiceNo(ph);
            const inNotes = invoices.some(
              (inv) =>
                Number(inv.customerId) === Number(ph.customerId) &&
                typeof inv.notes === 'string' &&
                [ph.orderNumber, String(ph.id)].some(
                  (ref) => ref && orderRefInNotes(inv.notes, String(ref)),
                ),
            );
            if (invoiceNoSet.has(derived) || inNotes)
              candidatePhIdSet.add(ph.id);
          }
        }
        const candidatePhIds = Array.from(candidatePhIdSet);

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
        ({ deletedWorkCount } = await removeSubscriptionDependents(
          tx,
          orphanSubIds,
        ));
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

      // 6. Retire exclusive PaymentHistory rows (soft delete: the transaction record is preserved for
      //    accounting, refunds and audit, but hidden from customer purchase history & reconciliation).
      let deletedPaymentHistoryCount = 0;
      if (
        exclusivePaymentHistoryIds.length > 0 &&
        tx.paymentHistory?.updateMany
      ) {
        const phRes = await tx.paymentHistory.updateMany({
          where: { id: { in: exclusivePaymentHistoryIds } },
          data: { deletedAt: now },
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

      logger.log(
        `[PURCHASE_DELETE] outcome=SUCCESS actor=${actorName}(${actorId ?? 'n/a'}) module=${moduleName} ` +
          `invoiceIds=[${foundIds.join(',')}] subscriptionIds=[${orphanSubIds.join(',')}] ` +
          `works=${deletedWorkCount} paymentRowsRetired=${deletedPaymentHistoryCount} at=${now.toISOString()}`,
      );

      return {
        deletedCount: foundIds.length,
        deletedIds: foundIds,
        deletedSubscriptionIds: orphanSubIds,
        deletedWorkCount,
        deletedPaymentHistoryCount,
      };
    });
  } catch (err: any) {
    logger.error(
      `[PURCHASE_DELETE] outcome=FAILED actor=${actorName}(${actorId ?? 'n/a'}) module=${moduleName} ` +
        `invoiceIds=[${ids.join(',')}] at=${now.toISOString()} error=${err?.message || err}`,
    );
    throw err;
  }
}

// Keep backward-compatible alias for callers importing softDeletePurchasesGlobal
export const softDeletePurchasesGlobal = hardDeletePurchasesGlobal;
