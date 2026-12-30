import { buildPosProposalOffer } from '../pos/pos-proposal-offer';
import { buildInvoicePricing, buildProposalPricing } from './customer-pricing.util';

/**
 * Unified "my plans" read model for the Customer App.
 *
 * Pure functions over rows the callers already loaded (customer-scoped). Nothing here writes,
 * so no duplicate subscription / order / receipt can be produced by displaying a plan.
 * Existing sources of truth are reused as-is:
 *   - CustomerSubscription (+ Invoice / InvoicePayment for POS, SubscriptionInstallment, PaymentHistory)
 *   - PosProposal (via buildPosProposalOffer) and LeadPlanProposal (via getCustomerProposals)
 */

export type PlanSource = 'POS' | 'PROPOSAL' | 'CUSTOMER_APP' | 'CUSTOM';
export type PlanPaymentStatus = 'PAID' | 'PARTIALLY_PAID' | 'PAYMENT_PENDING' | 'PAYMENT_FAILED' | 'REFUNDED';
export type PlanDisplayStatus =
  | 'ACTIVE'
  | 'UPCOMING'
  | 'PENDING_PAYMENT'
  | 'PROPOSAL_SENT'
  | 'PAST_DUE'
  | 'TRIAL'
  | 'EXPIRED'
  | 'CANCELLED';
export type PayActionType = 'POS_PROPOSAL' | 'LEAD_PROPOSAL' | 'BALANCE';

const round2 = (v: any) => Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;
const upper = (v: unknown) => String(v ?? '').trim().toUpperCase();
const iso = (d: any) => (d ? new Date(d).toISOString() : null);
const EPS = 0.01;

/** Invoice payments that count as received money (never PENDING_VERIFICATION / FAILED / REVERSED). */
export function confirmedInvoiceReceived(payments: any[] = []): number {
  return round2(
    payments
      .filter((p) => upper(p.status || 'CONFIRMED') === 'CONFIRMED')
      .reduce((s, p) => s + Math.max(0, Number(p.amount || 0) - Number(p.refundedAmount || 0)), 0),
  );
}

export function featureLabels(raw: any): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((f) => {
      if (typeof f === 'string') return f;
      if (f && typeof f === 'object') return String(f.name || f.title || f.label || f.feature || '').trim();
      return '';
    })
    .filter(Boolean);
}

/**
 * Every payment transaction of a plan, oldest first: gateway/PaymentHistory rows plus POS legs still
 * awaiting verification. Only SUCCESS rows have a receipt (receiptId = the unique per-payment id).
 */
export function buildPaymentList(sub: any, posInvoice: any | null) {
  const rows = (sub.payments || []).map((p: any) => ({
    id: `ph-${p.id}`,
    paymentHistoryId: p.id,
    receiptId: upper(p.status) === 'SUCCESS' ? p.paymentId || p.transactionId || null : null,
    amount: round2(p.totalAmount),
    date: iso(p.createdAt),
    method: p.paymentMethod ?? null,
    status: upper(p.status),
    transactionId: p.transactionId ?? null,
    orderNumber: p.orderNumber ?? null,
  }));
  for (const leg of posInvoice?.payments || []) {
    if (leg.paymentHistoryId || upper(leg.status || 'CONFIRMED') === 'CONFIRMED') continue; // already represented above
    rows.push({
      id: `ip-${leg.id}`,
      paymentHistoryId: null,
      receiptId: null,
      amount: round2(leg.amount),
      date: iso(leg.paymentDate || leg.createdAt),
      method: leg.paymentMethod ?? null,
      status: upper(leg.status),
      transactionId: leg.transactionRef ?? null,
      orderNumber: posInvoice.invoiceNo ?? null,
    });
  }
  return rows.sort((a: any, b: any) => +new Date(a.date || 0) - +new Date(b.date || 0));
}

export function resolveSource(sub: any, posInvoice: any | null): PlanSource {
  if (posInvoice) return 'POS';
  if (sub.proposalId) return 'PROPOSAL';
  if (isCustomBuilderSubscription(sub)) return 'CUSTOM';
  return 'CUSTOMER_APP';
}

/**
 * A genuine Custom Plan is one built in the Custom Plan Builder (it has a CustomPlanOrder) or one on the
 * CUSTOM placeholder plan. A negotiated price/feature override on a regular plan (e.g. a POS proposal
 * for Basic) is NOT a custom plan: the real plan name must keep showing.
 */
export function isCustomBuilderSubscription(sub: any): boolean {
  const code = String(sub?.plan?.code || '').toUpperCase();
  return (sub?.customPlanOrders || []).length > 0 || code === 'CUSTOM' || code.startsWith('CUSTOM_');
}

/** Which invoice is the plan's billing record: the POS invoice if any. */
export function pickPosInvoice(sub: any): any | null {
  const invoices = (sub.invoices || []).filter((i: any) => !i.deletedAt && upper(i.status) !== 'CANCELLED');
  return invoices.find((i: any) => upper(i.source) === 'POS') || null;
}

export interface PlanAmounts {
  total: number;
  paid: number;
  balance: number;
  nextDueDate: string | null;
  nextDueAmount: number | null;
  basis: 'POS_INVOICE' | 'INSTALLMENTS' | 'PAYMENTS';
}

/**
 * Amounts come from the same records each channel already maintains:
 * POS -> Invoice/InvoicePayment, app ADVANCE/installments -> SubscriptionInstallment,
 * direct full purchase -> successful PaymentHistory rows.
 */
export function computeAmounts(sub: any, posInvoice: any | null): PlanAmounts {
  if (posInvoice) {
    const planItemsCount = (posInvoice.items || []).filter((it: any) => Number(it.planId) > 0).length;
    const subNet = round2(
      Math.max(
        0,
        sub.customPrice != null
          ? Number(sub.customPrice)
          : Number(sub.originalAmount || 0) - Number(sub.discountAmount || 0),
      ),
    );
    const isMultiPlanOrder = planItemsCount > 1 && subNet > EPS;

    const total = isMultiPlanOrder ? subNet : round2(posInvoice.totalAmount);
    const paid = isMultiPlanOrder
      ? Math.min(total, round2(sub.paidAmount || 0))
      : confirmedInvoiceReceived(posInvoice.payments || []);
    const balance = Math.max(0, round2(total - paid));
    return {
      total,
      paid,
      balance,
      nextDueDate: balance > EPS ? iso(posInvoice.nextInstallmentDate || posInvoice.dueDate) : null,
      nextDueAmount:
        balance > EPS
          ? Math.min(balance, round2(isMultiPlanOrder ? balance : (posInvoice.nextInstallmentAmount ?? balance)))
          : null,
      basis: 'POS_INVOICE',
    };
  }

  const installments = (sub.installments || []).filter((i: any) => !i.deletedAt && upper(i.status) !== 'CANCELLED');
  if (installments.length > 0) {
    const verifiedPaid = (i: any) =>
      upper(i.status) === 'PAID' && (!i.paymentHistoryId || !i.paymentHistory || upper(i.paymentHistory.status) === 'SUCCESS');
    const total = round2(installments.reduce((s: number, i: any) => s + Number(i.totalAmount || 0), 0));
    const paid = round2(installments.filter(verifiedPaid).reduce((s: number, i: any) => s + Number(i.totalAmount || 0), 0));
    const next = installments
      .filter((i: any) => !verifiedPaid(i))
      .sort((a: any, b: any) => Number(a.installmentNumber) - Number(b.installmentNumber))[0];
    return {
      total,
      paid,
      balance: Math.max(0, round2(total - paid)),
      nextDueDate: next ? iso(next.dueDate) : null,
      nextDueAmount: next ? round2(next.totalAmount) : null,
      basis: 'INSTALLMENTS',
    };
  }

  const payments = (sub.payments || []).filter((p: any) => upper(p.status) === 'SUCCESS');
  const hasRefunded = (sub.payments || []).some((p: any) => upper(p.status) === 'REFUNDED');
  const paidFromHistory = round2(payments.reduce((s: number, p: any) => s + Number(p.totalAmount || 0), 0));
  const paidFromAllocatedSub = !hasRefunded && payments.length === 0 ? round2(Number(sub.paidAmount || 0)) : 0;
  const paid = Math.max(paidFromHistory, paidFromAllocatedSub);
  const activeInvoice = (sub.invoices || []).find((i: any) => !i.deletedAt && upper(i.status) !== 'CANCELLED');
  const quoted = activeInvoice?.totalAmount != null
    ? Number(activeInvoice.totalAmount)
    : sub.customPrice != null
    ? Number(sub.customPrice)
    : Number(sub.originalAmount || 0) - Number(sub.discountAmount || 0);
  const quotedTotal = round2(Math.max(0, quoted));
  const total = quotedTotal > EPS ? Math.max(quotedTotal, paid) : paid;
  const balance = Math.max(0, round2(total - paid));
  return {
    total,
    paid,
    balance,
    nextDueDate: null,
    nextDueAmount: null,
    basis: 'PAYMENTS',
  };
}

export function derivePaymentStatus(sub: any, amounts: PlanAmounts): PlanPaymentStatus {
  const payments: any[] = sub.payments || [];
  const hasSuccess = payments.some((p) => upper(p.status) === 'SUCCESS');
  const refunded = payments.length > 0 && payments.every((p) => upper(p.status) === 'REFUNDED');
  if (refunded && amounts.paid <= EPS) return 'REFUNDED';
  if (amounts.total > EPS && amounts.balance <= EPS) return 'PAID';
  if (amounts.paid > EPS && amounts.balance > EPS) return 'PARTIALLY_PAID';
  if (!hasSuccess && payments.some((p) => upper(p.status) === 'FAILED')) return 'PAYMENT_FAILED';
  if (amounts.total <= EPS && hasSuccess) return 'PAID';
  return 'PAYMENT_PENDING';
}

export function deriveDisplayStatus(sub: any, paymentStatus: PlanPaymentStatus, now: Date): PlanDisplayStatus {
  const status = upper(sub.status);
  if (status === 'CANCELED' || status === 'CANCELLED') return 'CANCELLED';
  if (status === 'EXPIRED') return 'EXPIRED';
  const start = sub.startDate ? new Date(sub.startDate) : null;
  const end = sub.endDate ? new Date(sub.endDate) : null;
  if (status === 'ACTIVE') {
    if (end && end < now) return 'EXPIRED';
    if (start && start > now) return 'UPCOMING';
    return 'ACTIVE';
  }
  if (status === 'PAST_DUE') return 'PAST_DUE';
  if (status === 'TRIAL') return 'TRIAL';
  // PENDING: never presented as active until the existing activation rule has run.
  if (end && end < now && paymentStatus !== 'PAID') return 'EXPIRED';
  return 'PENDING_PAYMENT';
}

export function buildSubscriptionEntry(sub: any, now = new Date()) {
  const posInvoice = pickPosInvoice(sub);
  const amounts = computeAmounts(sub, posInvoice);
  const paymentStatus = derivePaymentStatus(sub, amounts);
  const status = deriveDisplayStatus(sub, paymentStatus, now);
  const source = resolveSource(sub, posInvoice);
  const closed = status === 'CANCELLED' || status === 'EXPIRED';
  const features = featureLabels(sub.customFeatures).length ? featureLabels(sub.customFeatures) : featureLabels(sub.plan?.features);

  // Balance can be collected online only where a server-side settlement path exists.
  const canPayNow = !closed && amounts.balance > EPS && paymentStatus !== 'REFUNDED' && ['POS_INVOICE', 'INSTALLMENTS'].includes(amounts.basis);
  const successful = (sub.payments || []).filter((p: any) => upper(p.status) === 'SUCCESS');
  const latest = [...(sub.payments || [])].sort((a: any, b: any) => +new Date(b.createdAt) - +new Date(a.createdAt))[0];
  const cal = upper(sub.calendarGenerationStatus);

  return {
    entryType: 'SUBSCRIPTION' as const,
    key: `sub-${sub.id}`,
    subscriptionId: sub.id,
    planId: sub.planId,
    planName: sub.plan?.name || 'Subscription Plan',
    planCode: sub.plan?.code || null,
    features,
    billingCycle: sub.billingCycle,
    source,
    sourceLabel: source === 'POS' ? 'POS' : source === 'PROPOSAL' ? 'Proposal' : source === 'CUSTOM' ? 'Custom Plan' : 'Customer App',
    proposalId: sub.proposalId ?? null,
    invoiceId: posInvoice?.id ?? null,
    invoiceNo: posInvoice?.invoiceNo ?? latest?.orderNumber ?? null,
    purchaseDate: iso(sub.purchaseDate ?? sub.createdAt),
    totalAmount: amounts.total,
    paidAmount: amounts.paid,
    balanceAmount: amounts.balance,
    currency: 'INR',
    paymentStatus,
    // POS-priced plans: the persisted invoice breakdown (discount / tax / extra charges), never the catalogue price.
    pricing: posInvoice ? buildInvoicePricing(posInvoice, amounts.paid, amounts.balance) : null,
    subscriptionStatus: status,
    rawStatus: sub.status,
    isActive: status === 'ACTIVE',
    startDate: iso(sub.startDate),
    endDate: iso(sub.endDate),
    nextDueDate: amounts.nextDueDate,
    nextDueAmount: amounts.nextDueAmount,
    canPayNow,
    canRetryPayment: canPayNow && paymentStatus === 'PAYMENT_FAILED',
    payAction: canPayNow ? { type: 'BALANCE' as PayActionType, subscriptionId: sub.id, amount: amounts.nextDueAmount ?? amounts.balance } : null,
    message: closed ? `This plan is ${status === 'CANCELLED' ? 'cancelled' : 'expired'}.` : null,
    calendarStatus: sub.calendarGenerationStatus || null,
    calendarReady: cal === 'GENERATED' || cal === 'COMPLETED' || Boolean(sub.calendarLastGeneratedAt),
    payments: buildPaymentList(sub, posInvoice),
    receipts: successful.map((p: any) => ({
      receiptId: p.paymentId || p.transactionId || null,
      paymentHistoryId: p.id,
      amount: round2(p.totalAmount),
      date: iso(p.createdAt),
      method: p.paymentMethod ?? null,
      transactionId: p.transactionId ?? null,
      orderNumber: p.orderNumber ?? null,
    })),
  };
}

/** Admin POS proposal that has not produced a subscription yet. */
export function buildPosProposalEntry(proposal: any, subscription?: { status?: string } | null) {
  const offer = buildPosProposalOffer(proposal, subscription ?? null);
  const status = upper(offer.status);
  if (status === 'PAID') return null; // the resulting subscription is listed instead
  const closed = ['EXPIRED', 'REJECTED', 'CANCELLED'].includes(status);
  const total = Number(offer.totalWithTax ?? offer.finalPayableAmount ?? 0);
  return {
    entryType: 'PROPOSAL' as const,
    key: `pos-proposal-${offer.proposalId}`,
    subscriptionId: null,
    planId: offer.planId,
    planName: offer.planName || 'Proposed Plan',
    planCode: offer.planCode,
    features: featureLabels(offer.features),
    items: offer.items || [],
    billingCycle: offer.billingCycle,
    source: 'POS' as PlanSource,
    sourceLabel: 'Proposal (Admin POS)',
    proposalId: offer.proposalId,
    proposalNumber: offer.proposalNumber,
    invoiceId: null,
    invoiceNo: null,
    purchaseDate: iso(offer.proposalDate),
    totalAmount: round2(total),
    paidAmount: 0,
    balanceAmount: closed ? 0 : round2(total),
    currency: offer.currency || 'INR',
    paymentStatus: 'PAYMENT_PENDING' as PlanPaymentStatus,
    pricing: buildProposalPricing(offer),
    subscriptionStatus: (closed ? (status === 'EXPIRED' ? 'EXPIRED' : 'CANCELLED') : 'PROPOSAL_SENT') as PlanDisplayStatus,
    rawStatus: status,
    isActive: false,
    startDate: iso(offer.packageStartDate),
    endDate: iso(offer.packageEndDate),
    nextDueDate: null,
    nextDueAmount: null,
    canPayNow: Boolean(offer.payable),
    canRetryPayment: false,
    payAction: offer.payable ? { type: 'POS_PROPOSAL' as PayActionType, proposalId: offer.proposalId, amount: round2(total) } : null,
    message: offer.message || null,
    calendarStatus: null,
    calendarReady: false,
    payments: [],
    receipts: [],
  };
}

/** Lead plan proposal (CRM lead -> customer) row from CustomerService.getCustomerProposals. */
export function buildLeadProposalEntry(p: any, now = new Date()) {
  if (p.alreadyPaid) return null; // paid -> shown through its subscription
  const status = upper(p.status);
  const validUntil = p.validUntil ? new Date(`${p.validUntil}T23:59:59`) : null;
  const expired = Boolean(validUntil && validUntil < now) || status === 'EXPIRED';
  const closed = expired || ['REJECTED', 'CANCELLED', 'DECLINED'].includes(status);
  const price = round2(p.agreedPrice);
  const total = round2(price + Math.round(price * 0.18)); // same 18% GST the checkout applies
  const eligible = !closed && price > 0 && !!p.planId;
  return {
    entryType: 'PROPOSAL' as const,
    key: `lead-proposal-${p.id}`,
    subscriptionId: null,
    planId: p.planId ?? null,
    planName: p.planName,
    planCode: p.planCode ?? null,
    features: featureLabels(p.features),
    billingCycle: p.billingCycle,
    source: 'PROPOSAL' as PlanSource,
    sourceLabel: 'Proposal',
    proposalId: p.id,
    proposalNumber: p.proposalNo,
    invoiceId: null,
    invoiceNo: null,
    purchaseDate: p.proposalDate ?? p.createdAt ?? null,
    totalAmount: total,
    paidAmount: 0,
    balanceAmount: closed ? 0 : total,
    currency: 'INR',
    paymentStatus: 'PAYMENT_PENDING' as PlanPaymentStatus,
    subscriptionStatus: (closed ? (expired ? 'EXPIRED' : 'CANCELLED') : 'PROPOSAL_SENT') as PlanDisplayStatus,
    rawStatus: status,
    isActive: false,
    startDate: null,
    endDate: null,
    validUntil: p.validUntil ?? null,
    nextDueDate: null,
    nextDueAmount: null,
    canPayNow: eligible,
    canRetryPayment: false,
    payAction: eligible ? { type: 'LEAD_PROPOSAL' as PayActionType, proposalId: p.id, amount: total } : null,
    message: expired ? 'This proposal has expired.' : closed ? 'This proposal is no longer open for payment.' : null,
    calendarStatus: null,
    calendarReady: false,
    payments: [],
    receipts: [],
  };
}

const ORDER: Record<string, number> = {
  ACTIVE: 0,
  PAST_DUE: 1,
  PENDING_PAYMENT: 2,
  PROPOSAL_SENT: 3,
  TRIAL: 4,
  UPCOMING: 5,
  EXPIRED: 8,
  CANCELLED: 9,
};

/** Open/payable and active plans first, then historical; newest first within a group. */
export function sortEntries<T extends { subscriptionStatus: string; purchaseDate: string | null }>(entries: T[]): T[] {
  return [...entries].sort(
    (a, b) =>
      (ORDER[a.subscriptionStatus] ?? 7) - (ORDER[b.subscriptionStatus] ?? 7) ||
      +new Date(b.purchaseDate || 0) - +new Date(a.purchaseDate || 0),
  );
}

/**
 * Returns all valid, non-cancelled, non-expired subscription entries for the customer
 * (supporting multiple POS plans and existing Customer App subscriptions), deduplicated by
 * subscriptionId. Falls back to open payable proposals when no valid subscription exists.
 */
export function selectCanonicalPlanEntries<
  T extends {
    entryType: string;
    source: string;
    subscriptionStatus: string;
    subscriptionId?: number | null;
    proposalId?: number | null;
    canPayNow?: boolean;
    purchaseDate: string | null;
  },
>(entries: T[]): T[] {
  const sorted = sortEntries(entries);
  const validSubs = sorted.filter(
    (e) =>
      e.entryType === 'SUBSCRIPTION' &&
      e.subscriptionStatus !== 'CANCELLED' &&
      e.subscriptionStatus !== 'EXPIRED',
  );

  if (validSubs.length > 0) {
    const seenIds = new Set<number>();
    const deduped: T[] = [];
    for (const sub of validSubs) {
      if (sub.subscriptionId != null) {
        if (seenIds.has(sub.subscriptionId)) continue;
        seenIds.add(sub.subscriptionId);
      }
      deduped.push(sub);
    }
    return deduped;
  }

  const openProposal = sorted.find(
    (e) => e.entryType === 'PROPOSAL' && e.canPayNow === true,
  );
  return openProposal ? [openProposal] : [];
}
