import { BadRequestException } from '@nestjs/common';
import { SubscriptionBillingCycle } from '@prisma/client';
import { billingCycleLabel, normalizeBillingCycle } from '../subscription/billing-cycle.util';

/**
 * Admin POS proposal -> converted customer offer.
 *
 * A POS proposal (pos_proposals) is linked to its CRM lead and, once the lead is
 * CLOSED_WON, to the converted customer (linkedCustomerId). The customer pays the
 * saved proposal snapshot; nothing here reads the live plan catalog price.
 *
 * Status flow: SENT -> ACCEPTED (lead CLOSED_WON) -> PAID (verified payment).
 */
export const POS_PAYABLE_STATUSES = ['ACCEPTED', 'SENT', 'PENDING'];
export const POS_CLOSED_STATUSES = ['EXPIRED', 'REJECTED', 'CANCELLED'];
export const POS_PAID_STATUS = 'PAID';
/** Same GST rule the existing online plan/proposal checkout applies on top of the agreed price. */
/** POS prices the proposal (Net Total is final); no GST is added at customer checkout. */
export const POS_PROPOSAL_TAX_RATE = 0;

const upper = (value: unknown) => String(value || '').trim().toUpperCase();
const time = (value: unknown) => (value ? new Date(value as any).getTime() : 0);

/** The single plan-linked row of a proposal, or a reason it cannot be paid online. */
export function posProposalPlanItem(proposal: any): { item: any | null; reason?: string } {
  const planItems = (Array.isArray(proposal?.items) ? proposal.items : []).filter(
    (item: any) => item?.planId && item?.planSnapshot && typeof item.planSnapshot === 'object',
  );
  if (planItems.length === 1) return { item: planItems[0] };
  return {
    item: null,
    reason: planItems.length === 0
      ? 'This proposal does not reference a subscription plan.'
      : 'This proposal contains more than one subscription plan. Please contact your account manager to complete payment.',
  };
}

/**
 * Pick the customer's current proposal: an ACCEPTED one first, then a SENT/PENDING
 * one sent after the last accepted/paid proposal, then the last PAID one, then the
 * latest closed one (so the app can explain why it is not payable).
 */
export function pickPosProposal(rows: any[]): any | null {
  const list = [...(rows || [])].sort((a, b) => time(b.updatedAt) - time(a.updatedAt) || Number(b.id) - Number(a.id));
  const accepted = list.find((r) => upper(r.status) === 'ACCEPTED');
  if (accepted) return accepted;
  const lastSettled = Math.max(0, ...list.filter((r) => ['ACCEPTED', POS_PAID_STATUS].includes(upper(r.status))).map((r) => time(r.createdAt)));
  const open = list
    .filter((r) => ['SENT', 'PENDING'].includes(upper(r.status)) && time(r.createdAt) > lastSettled)
    .sort((a, b) => time(b.createdAt) - time(a.createdAt) || Number(b.id) - Number(a.id))[0];
  if (open) return open;
  return list.find((r) => upper(r.status) === POS_PAID_STATUS) || list.find((r) => POS_CLOSED_STATUSES.includes(upper(r.status))) || null;
}

/** The authenticated customer's own POS proposal (by linked customer or its origin lead). */
export async function findCustomerPosProposal(prisma: any, customerId: number): Promise<any | null> {
  if (typeof prisma?.posProposal?.findMany !== 'function') return null;
  const customer = await prisma.customer.findFirst({
    where: { id: Number(customerId), deletedAt: null },
    select: { id: true, leadId: true },
  });
  if (!customer) return null;
  const or: any[] = [{ linkedCustomerId: customer.id }];
  if (customer.leadId) or.push({ leadId: customer.leadId });
  const rows = await prisma.posProposal.findMany({
    where: { deletedAt: null, status: { not: 'DRAFT' }, OR: or },
    include: { items: true },
    orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
  });
  // A lead-matched proposal already linked to a different customer is never returned.
  return pickPosProposal(rows.filter((r: any) => r.linkedCustomerId == null || Number(r.linkedCustomerId) === customer.id));
}

/** Customer-facing offer built only from the saved proposal snapshot. */
export function buildPosProposalOffer(proposal: any, subscription?: { status?: string } | null) {
  const status = upper(proposal.status);
  const { item, reason } = posProposalPlanItem(proposal);
  const snap = (item?.planSnapshot || {}) as Record<string, any>;
  const cycle = item ? normalizeBillingCycle(snap.billingCycle || item.planType) : null;
  const quantity = Number(item?.quantity || 1);
  const durationMonths = item ? Number(snap.durationMonths || 0) * quantity || null : null;
  const finalPayableAmount = Number(proposal.netTotal);
  const amountKnown = Number.isFinite(finalPayableAmount) && finalPayableAmount > 0;
  const taxAmount = amountKnown ? Math.round(finalPayableAmount * POS_PROPOSAL_TAX_RATE) : null;

  let payable = POS_PAYABLE_STATUSES.includes(status) && Boolean(item) && amountKnown;
  let message: string | null = null;
  if (status === POS_PAID_STATUS) message = 'This proposal has been paid.';
  else if (POS_CLOSED_STATUSES.includes(status)) {
    message = `This proposal is ${status.toLowerCase()} and can no longer be paid. Please contact your account manager for a new proposal.`;
  } else if (!item) message = reason || null;
  else if (!amountKnown) message = 'The proposal amount is unavailable. Please contact your account manager.';
  if (message) payable = false;

  return {
    proposalId: proposal.id,
    proposalNumber: proposal.proposalNumber,
    status,
    leadId: proposal.leadId,
    customerId: proposal.linkedCustomerId ?? null,
    planId: item?.planId ?? null,
    planName: snap.planName || item?.planName || null,
    planCode: snap.code || null,
    planDescription: snap.description || null,
    features: Array.isArray(snap.features) ? snap.features : [],
    quotas: {
      userLimit: snap.userLimit ?? null,
      leadLimit: snap.leadLimit ?? null,
      storageQuota: snap.storageQuota ?? null,
      duration: snap.duration ?? null,
    },
    billingCycle: cycle,
    billingCycleLabel: cycle ? billingCycleLabel(cycle) : null,
    durationMonths,
    quantity: item ? quantity : null,
    items: (proposal.items || []).map((row: any) => ({
      planId: row.planId ?? null,
      planName: row.planName,
      billingCycle: row.planType,
      quantity: row.quantity,
      unitPrice: row.unitPrice,
      lineTotal: row.lineTotal,
    })),
    originalPrice: Number(proposal.subtotal),
    discountType: proposal.discountType,
    discountValue: Number(proposal.discountValue || 0),
    discountAmount: Number(proposal.discountAmount || 0),
    finalPayableAmount: amountKnown ? finalPayableAmount : null,
    taxRate: POS_PROPOSAL_TAX_RATE,
    taxAmount,
    totalWithTax: amountKnown ? finalPayableAmount + (taxAmount as number) : null,
    currency: proposal.currency || 'INR',
    proposalDate: proposal.posDate ?? proposal.createdAt ?? null,
    packageStartDate: proposal.packageStartDate ?? null,
    packageEndDate: proposal.packageEndDate ?? null,
    proposalExpiryDate: null,
    paymentStatus: status === POS_PAID_STATUS ? 'PAID' : payable ? 'PENDING' : 'NOT_PAYABLE',
    subscriptionStatus: subscription?.status ?? null,
    payable,
    message,
  };
}

/**
 * Payment context for the existing Razorpay flow. Only the customer's current
 * proposal (see findCustomerPosProposal) can be paid, and only from its snapshot.
 */
export async function resolvePosProposalPaymentContext(
  prisma: any,
  customerId: number,
  posProposalIdRaw: unknown,
  allowPaid = false,
) {
  const posProposalId = Number(posProposalIdRaw);
  if (!Number.isInteger(posProposalId) || posProposalId <= 0) throw new BadRequestException('Invalid proposal ID.');
  const current = await findCustomerPosProposal(prisma, customerId);
  if (!current || Number(current.id) !== posProposalId) {
    throw new BadRequestException('This proposal is not the current proposal for your account.');
  }
  const offer = buildPosProposalOffer(current);
  const paidAlready = offer.status === POS_PAID_STATUS;
  if (!offer.payable && !(allowPaid && paidAlready)) {
    throw new BadRequestException(paidAlready ? 'Payment for this proposal has already been recorded.' : offer.message || 'This proposal cannot be paid.');
  }
  return {
    source: 'POS' as const,
    proposalId: current.id,
    posProposalId: current.id,
    proposalNumber: current.proposalNumber,
    proposalStatus: offer.status,
    leadId: current.leadId,
    planId: offer.planId as number,
    planName: offer.planName || 'Proposed Plan',
    agreedPrice: offer.finalPayableAmount as number,
    originalAmount: offer.originalPrice,
    discountAmount: offer.discountAmount,
    billingCycle: offer.billingCycle as SubscriptionBillingCycle,
    durationMonths: offer.durationMonths as number,
    effectiveFeatures: offer.features as string[],
    userLimit: offer.quotas.userLimit != null ? Number(offer.quotas.userLimit) : null,
    leadLimit: offer.quotas.leadLimit != null ? Number(offer.quotas.leadLimit) : null,
    storageLimitBytes: null as number | null,
  };
}

export type PosProposalPaymentContext = Awaited<ReturnType<typeof resolvePosProposalPaymentContext>>;
