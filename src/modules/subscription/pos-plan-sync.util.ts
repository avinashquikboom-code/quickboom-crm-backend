import { BadRequestException, NotFoundException } from '@nestjs/common';
import { InvoiceStatus, PaymentMethod, SubscriptionStatus } from '@prisma/client';
import { decideLifecycle, loadPartialPaymentPolicy } from './partial-payment-policy.util';
import { billingCycleDurationMonths, normalizeBillingCycle } from './billing-cycle.util';
import { calculateSecondInstallmentDate, calculatePlanExpiry, parseCalendarDateInput, resolvePlanSubscriptionDates } from '../../common/utils/subscription-date.util';

/**
 * Single place where a POS bill becomes a CustomerSubscription + PaymentHistory.
 * The POS Invoice / InvoicePayment rows stay the source of truth: the subscription is linked via
 * Invoice.subscriptionId and each confirmed InvoicePayment gets exactly one PaymentHistory row via
 * InvoicePayment.paymentHistoryId. The Customer App reads those same rows.
 * All functions accept a Prisma client or transaction client and are idempotent.
 */

const round2 = (v: any) => Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;

export function mapPosPaymentMethod(method?: string | null): PaymentMethod {
  switch (String(method || '').toUpperCase().replace(/[\s-]+/g, '_')) {
    case 'CASH': return PaymentMethod.CASH;
    case 'UPI':
    case 'MANUAL_UPI': return PaymentMethod.UPI;
    case 'CARD':
    case 'CREDIT_CARD':
    case 'DEBIT_CARD': return PaymentMethod.CREDIT_CARD;
    case 'NET_BANKING': return PaymentMethod.NET_BANKING;
    case 'CHEQUE': return PaymentMethod.CHEQUE;
    case 'BANK_TRANSFER': return PaymentMethod.BANK_TRANSFER;
    case 'RAZORPAY': return PaymentMethod.RAZORPAY;
    default: return PaymentMethod.OTHER;
  }
}

export interface PosPlanItem {
  planId: number;
  cycle?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  name?: string | null;
  autoRenew?: boolean;
  nextInstallmentDate?: string | null;
}

/** Creates one PaymentHistory for a confirmed InvoicePayment (skips if already linked). */
async function createPaymentHistoryForLeg(db: any, invoice: any, leg: any, plan: { id: number; name: string } | null, subscriptionId: number | null, cycle: any) {
  if (leg.paymentHistoryId) return null;
  const status = String(leg.status || 'CONFIRMED').toUpperCase();
  if (status !== 'CONFIRMED') return null; // pending/failed legs never become "paid" history
  const total = round2(leg.amount);
  const invoiceTotal = Number(invoice.totalAmount || 0);
  const tax = invoiceTotal > 0 ? round2((total * Number(invoice.taxAmount || 0)) / invoiceTotal) : 0;
  const ph = await db.paymentHistory.create({
    data: {
      customerId: invoice.customerId,
      subscriptionId,
      planId: plan?.id ?? null,
      planName: plan?.name ?? invoice.planName ?? 'POS Purchase',
      billingCycle: cycle ?? null,
      amount: round2(total - tax),
      taxAmount: tax,
      totalAmount: total,
      currency: 'INR',
      status: 'SUCCESS',
      paymentMethod: mapPosPaymentMethod(leg.paymentMethod),
      paymentId: `POS-${invoice.id}-${leg.id}`,
      orderNumber: invoice.invoiceNo,
      orderId: `POS-ORD-${invoice.id}`,
      transactionId: leg.transactionRef || leg.receiptNo || `POS-TXN-${invoice.id}-${leg.id}`,
    },
  });
  await db.invoicePayment.update({ where: { id: leg.id }, data: { paymentHistoryId: ph.id } });
  return ph;
}

/** Expires the customer's other ACTIVE subscriptions, matching the existing admin activation rule. */
async function expireOtherActive(db: any, customerId: number, keepIds: number[]) {
  await db.customerSubscription.updateMany({
    where: { customerId, status: SubscriptionStatus.ACTIVE, deletedAt: null, id: { notIn: keepIds } },
    data: { status: SubscriptionStatus.EXPIRED },
  });
}

/**
 * Finds all CustomerSubscriptions belonging to a POS invoice (supports multi-plan orders
 * where Invoice.subscriptionId only points to the first subscription).
 */
async function findOrderSubscriptions(db: any, invoice: any): Promise<any[]> {
  const subsById = new Map<number, any>();
  const include = { plan: true };

  if (invoice.subscriptionId) {
    const primary = await db.customerSubscription.findUnique({
      where: { id: Number(invoice.subscriptionId) },
      include,
    });
    if (primary && !primary.deletedAt) {
      subsById.set(primary.id, primary);
    }
  }

  const planItems = (invoice.items || []).filter((it: any) => Number(it.planId) > 0);
  if (planItems.length > 1 && invoice.customerId && db.customerSubscription?.findMany) {
    const planIds = Array.from(new Set(planItems.map((it: any) => Number(it.planId))));
    const invCreated = invoice.createdAt ? new Date(invoice.createdAt).getTime() : Date.now();
    const windowStart = new Date(invCreated - 10 * 60 * 1000);
    const windowEnd = new Date(invCreated + 10 * 60 * 1000);

    const candidates = await db.customerSubscription.findMany({
      where: {
        customerId: invoice.customerId,
        planId: { in: planIds },
        deletedAt: null,
        createdAt: { gte: windowStart, lte: windowEnd },
      },
      include,
      orderBy: { id: 'asc' },
    });

    for (const c of candidates || []) {
      if (!subsById.has(c.id)) {
        subsById.set(c.id, c);
      }
    }
  }

  return Array.from(subsById.values()).sort((a, b) => a.id - b.id);
}

/**
 * Proportionally allocates confirmed invoice payments across all subscriptions in an order
 * based on each subscription's net payable amount. Ensures the sum equals totalConfirmedPaid.
 */
export function allocatePaymentAcrossSubscriptions(
  subs: Array<{ id: number; originalAmount?: any; discountAmount?: any; customPrice?: any }>,
  totalConfirmedPaid: number,
): Map<number, number> {
  const result = new Map<number, number>();
  if (!subs.length) return result;
  const totalPaid = Math.max(0, round2(totalConfirmedPaid));
  if (subs.length === 1) {
    result.set(subs[0].id, totalPaid);
    return result;
  }

  const weights = subs.map((s) => {
    const raw =
      s.customPrice != null
        ? Number(s.customPrice)
        : Math.max(0, Number(s.originalAmount || 0) - Number(s.discountAmount || 0));
    return Math.max(0, round2(raw));
  });
  const totalWeight = round2(weights.reduce((sum, w) => sum + w, 0));

  let remaining = totalPaid;
  for (let i = 0; i < subs.length; i++) {
    if (i === subs.length - 1) {
      result.set(subs[i].id, Math.max(0, round2(remaining)));
    } else if (totalWeight > 0) {
      const share = Math.min(remaining, round2((totalPaid * weights[i]) / totalWeight));
      result.set(subs[i].id, share);
      remaining = round2(remaining - share);
    } else {
      const share = Math.min(remaining, round2(totalPaid / subs.length));
      result.set(subs[i].id, share);
      remaining = round2(remaining - share);
    }
  }
  return result;
}

/**
 * Called inside the createBill transaction, after Invoice + InvoicePayments exist.
 * ACTIVE only when the invoice is fully paid; otherwise PENDING (never activates unpaid plans).
 */
export async function syncPosPlanPurchase(
  db: any,
  params: {
    invoice: any;
    legs: any[];
    item: PosPlanItem;
    itemBase: number;
    itemDiscount: number;
    actorId?: number | null;
    allowAdditional?: boolean;
    keepActiveIds?: number[];
  },
) {
  const { invoice, legs, item } = params;
  if (invoice.subscriptionId && !params.allowAdditional) {
    const existing = await db.customerSubscription.findUnique({ where: { id: invoice.subscriptionId }, include: { plan: true } });
    return { subscription: existing, activated: existing?.status === SubscriptionStatus.ACTIVE, duplicate: true };
  }
  const customer = await db.customer.findUnique({ where: { id: invoice.customerId } });
  if (!customer || customer.deletedAt || !customer.isActive) {
    throw new BadRequestException('Cannot sell a subscription plan to an archived or inactive customer.');
  }
  const plan = await db.plan.findFirst({ where: { id: item.planId, deletedAt: null } });
  if (!plan) throw new NotFoundException(`Plan #${item.planId} not found.`);

  const cycle = normalizeBillingCycle(item.cycle);
  const months = billingCycleDurationMonths(cycle);
  const requestedStart = item.startDate ? parseCalendarDateInput(item.startDate) : null;
  if (item.startDate && !requestedStart) throw new BadRequestException('Invalid plan start date.');
  const dates = resolvePlanSubscriptionDates(new Date(), months, item.startDate || null);
  const startDate = dates.startDate;
  let endDate = dates.endDate;
  if (item.endDate) {
    const parsedEnd = parseCalendarDateInput(item.endDate);
    if (!parsedEnd || parsedEnd <= startDate) throw new BadRequestException('Plan end date must be after the start date.');
    endDate = parsedEnd;
  } else {
    endDate = calculatePlanExpiry(startDate, months);
  }

  const fullyPaid = invoice.status === InvoiceStatus.PAID;
  const confirmedPaid = round2(legs.filter((l) => String(l.status || 'CONFIRMED').toUpperCase() === 'CONFIRMED').reduce((s, l) => s + Number(l.amount || 0), 0));
  // Activation follows the configured partial-payment policy and needs real confirmed money.
  const policy = await loadPartialPaymentPolicy(db, plan.id);
  const decision = decideLifecycle({ fullyPaid, confirmedPaid, policy, currentStatus: 'PENDING' });
  const status = decision.activate ? SubscriptionStatus.ACTIVE : SubscriptionStatus.PENDING;

  const autoRenew = item.autoRenew !== false;
  const sub = await db.customerSubscription.create({
    data: {
      customerId: invoice.customerId,
      planId: plan.id,
      billingCycle: cycle,
      status,
      startDate,
      endDate,
      duration: months,
      durationUnit: 'MONTH',
      autoRenew,
      originalAmount: round2(params.itemBase),
      discountAmount: round2(params.itemDiscount),
      paidAmount: confirmedPaid,
    },
    include: { plan: true },
  });
  const keepIds = Array.from(new Set([...(params.keepActiveIds || []), sub.id]));
  if (status === SubscriptionStatus.ACTIVE && startDate <= new Date()) {
    await expireOtherActive(db, invoice.customerId, keepIds);
  }

  const balanceAmt = Math.max(0, round2(Number(invoice.balanceAmount ?? Number(invoice.totalAmount || 0) - confirmedPaid)));
  const hasBalance = !fullyPaid && balanceAmt > 0.01;
  const nextInstDate = hasBalance
    ? (item.nextInstallmentDate ? parseCalendarDateInput(item.nextInstallmentDate) : null) ||
      calculateSecondInstallmentDate({ purchaseDate: new Date(), startDate, endDate, durationMonths: months })
    : null;
  const nextInstAmount = hasBalance ? balanceAmt : null;
  const nextBillingDate = autoRenew ? endDate : null;
  const nextBillingAmount = autoRenew ? round2(invoice.totalAmount) : null;

  await db.invoice.update({
    where: { id: invoice.id },
    data: {
      ...(invoice.subscriptionId ? {} : { subscriptionId: sub.id }),
      billingCycle: String(cycle),
      planName: invoice.planName || plan.name,
      nextBillingDate,
      nextBillingAmount,
      nextInstallmentDate: nextInstDate,
      nextInstallmentAmount: nextInstAmount,
    },
  });
  for (const leg of legs) await createPaymentHistoryForLeg(db, invoice, leg, plan, sub.id, cycle);
  await db.auditLog?.create?.({
    data: {
      customerId: invoice.customerId,
      userId: params.actorId || null,
      action: 'POS_PLAN_PURCHASED',
      module: 'POS',
      entityType: 'CustomerSubscription',
      entityId: String(sub.id),
      details: { invoiceId: invoice.id, invoiceNo: invoice.invoiceNo, planId: plan.id, status, paid: confirmedPaid },
    },
  });
  return { subscription: sub, activated: status === SubscriptionStatus.ACTIVE, calendarDue: decision.calendarDue, duplicate: false };
}

/**
 * Called after an additional payment is recorded on an existing POS invoice. Creates the matching
 * PaymentHistory, allocates confirmed payments across all subscriptions on the order, activates
 * eligible subscriptions per partial-payment policy, and returns all affected subscription IDs.
 */
export async function syncPosInvoicePayment(db: any, invoiceId: number, payment: any) {
  const invoice = await db.invoice.findFirst({
    where: { id: invoiceId, deletedAt: null },
    include: { items: true, payments: true },
  });
  if (!invoice) return { activated: false, calendarDue: false, subscriptionIds: [], results: [] };

  // Historical / unlinked POS invoice with plan items: create missing canonical subscriptions first.
  if (!invoice.subscriptionId && invoice.customerId) {
    const planItems = (invoice.items || []).filter((it: any) => Number(it.planId) > 0);
    if (planItems.length === 0) return { activated: false, calendarDue: false, subscriptionIds: [], results: [] };
    const settledLegs = (invoice.payments || []).filter((p: any) =>
      ['CONFIRMED', 'SUCCESS', 'PAID'].includes(String(p.status || '').toUpperCase()),
    );
    const totalConfirmed = round2(
      settledLegs.reduce((s: number, l: any) => s + Math.max(0, Number(l.amount || 0) - Number(l.refundedAmount || 0)), 0),
    );
    const tempSubs = planItems.map((pi: any, idx: number) => ({
      id: idx + 1,
      originalAmount: round2(Number(pi.unitPrice || 0) * Number(pi.quantity || 1)),
      discountAmount: round2(Number(pi.discount || 0)),
    }));
    const alloc = allocatePaymentAcrossSubscriptions(tempSubs, totalConfirmed);

    const keepIds: number[] = [];
    const results: Array<{ subscriptionId: number; activated: boolean; calendarDue: boolean; allocatedPaid: number; planName?: string }> = [];
    for (let idx = 0; idx < planItems.length; idx++) {
      const pi = planItems[idx];
      const itemAlloc = alloc.get(idx + 1) ?? 0;
      const synced = await syncPosPlanPurchase(db, {
        invoice,
        legs: idx === 0 ? settledLegs : [],
        item: { planId: Number(pi.planId), cycle: pi.billingCycle || invoice.billingCycle || 'MONTHLY' },
        itemBase: round2(Number(pi.unitPrice || 0) * Number(pi.quantity || 1)),
        itemDiscount: round2(Number(pi.discount || 0)),
        allowAdditional: idx > 0,
        keepActiveIds: keepIds,
      });
      if (synced?.subscription?.id) {
        if (planItems.length > 1) {
          await db.customerSubscription.update({
            where: { id: synced.subscription.id },
            data: { paidAmount: itemAlloc },
          });
        }
        keepIds.push(synced.subscription.id);
        results.push({
          subscriptionId: synced.subscription.id,
          activated: Boolean(synced.activated),
          calendarDue: Boolean(synced.calendarDue),
          allocatedPaid: itemAlloc,
          planName: synced.subscription.plan?.name,
        });
      }
    }
    const primaryResult = results[0];
    return {
      activated: results.some((r) => r.activated),
      calendarDue: results.some((r) => r.calendarDue),
      subscriptionId: primaryResult?.subscriptionId,
      customerId: invoice.customerId,
      planName: primaryResult?.planName,
      subscriptionIds: keepIds,
      results,
    };
  }

  if (!invoice.subscriptionId) return { activated: false, calendarDue: false, subscriptionIds: [], results: [] };

  const orderSubs = await findOrderSubscriptions(db, invoice);
  if (orderSubs.length === 0) return { activated: false, calendarDue: false, subscriptionIds: [], results: [] };

  const primarySub = orderSubs[0];
  await createPaymentHistoryForLeg(
    db,
    invoice,
    payment,
    primarySub.plan ? { id: primarySub.plan.id, name: primarySub.plan.name } : null,
    primarySub.id,
    primarySub.billingCycle,
  );

  const invoicePaidStatus = String(invoice.status || '').toUpperCase() === 'PAID';
  const settledLegs = (invoice.payments || []).filter((p: any) =>
    ['CONFIRMED', 'SUCCESS', 'PAID'].includes(String(p.status || '').toUpperCase()),
  );
  const confirmedFromLegs = round2(
    settledLegs.reduce((s: number, l: any) => s + Math.max(0, Number(l.amount || 0) - Number(l.refundedAmount || 0)), 0),
  );
  const isPaymentConfirmed = ['CONFIRMED', 'SUCCESS', 'PAID'].includes(
    String(payment?.status || 'CONFIRMED').toUpperCase(),
  );
  const totalConfirmedPaid =
    settledLegs.length > 0
      ? confirmedFromLegs
      : orderSubs.length === 1
        ? Math.max(
            round2(Number(primarySub.paidAmount || 0) + (isPaymentConfirmed ? Number(payment?.amount || 0) : 0)),
            round2(Number(invoice.paidAmount || 0)),
          )
        : round2(Number(invoice.paidAmount || 0));

  const allocatedBySub = allocatePaymentAcrossSubscriptions(orderSubs, totalConfirmedPaid);
  const orderSubIds = orderSubs.map((s) => s.id);
  const results: Array<{
    subscriptionId: number;
    activated: boolean;
    calendarDue: boolean;
    allocatedPaid: number;
    planName?: string;
  }> = [];

  let anyActivatedNow = false;
  let anyNeedExpireCheck = false;

  for (const sub of orderSubs) {
    const allocatedPaid = allocatedBySub.get(sub.id) ?? 0;
    const subPayable = Math.max(
      0,
      round2(
        sub.customPrice != null
          ? Number(sub.customPrice)
          : Number(sub.originalAmount || 0) - Number(sub.discountAmount || 0),
      ),
    );
    const subFullyPaid = invoicePaidStatus || (subPayable > 0.01 && allocatedPaid >= subPayable - 0.01);
    const policy = await loadPartialPaymentPolicy(db, sub.planId);
    const decision = decideLifecycle({
      fullyPaid: subFullyPaid,
      confirmedPaid: allocatedPaid,
      policy,
      currentStatus: sub.status,
      calendarGenerated:
        Boolean(sub.calendarLastGeneratedAt) ||
        String(sub.calendarGenerationStatus || '').toUpperCase() === 'GENERATED',
    });

    const data: any = { paidAmount: allocatedPaid };
    if (allocatedPaid > 0.01 && !sub.purchaseDate) {
      data.purchaseDate = invoice.issueDate || new Date();
    }
    if (decision.activate) {
      data.status = SubscriptionStatus.ACTIVE;
      if (!sub.startDate) data.startDate = new Date();
      anyActivatedNow = true;
      if (!sub.startDate || new Date(sub.startDate) <= new Date()) {
        anyNeedExpireCheck = true;
      }
    }
    await db.customerSubscription.update({ where: { id: sub.id }, data });

    results.push({
      subscriptionId: sub.id,
      activated: decision.activate,
      calendarDue: decision.calendarDue,
      allocatedPaid,
      planName: sub.plan?.name,
    });
  }

  if (anyNeedExpireCheck) {
    await expireOtherActive(db, invoice.customerId, orderSubIds);
  }

  if (invoicePaidStatus && typeof db.posProposal?.updateMany === 'function') {
    const planIds = Array.from(new Set(orderSubs.map((s) => s.planId).filter(Boolean)));
    if (planIds.length > 0) {
      await db.posProposal.updateMany({
        where: {
          linkedCustomerId: invoice.customerId,
          deletedAt: null,
          status: { in: ['DRAFT', 'SENT', 'PENDING', 'ACCEPTED'] },
          items: { some: { planId: { in: planIds } } },
        },
        data: { status: 'PAID' },
      });
    }
  }

  return {
    activated: anyActivatedNow,
    calendarDue: results.some((r) => r.calendarDue),
    subscriptionId: primarySub.id,
    subscriptionIds: orderSubIds,
    results,
    customerId: invoice.customerId,
    planName: primarySub.plan?.name,
  };
}

/** Full POS return/refund: cancel the linked subscription and mark its payment rows refunded. */
export async function syncPosInvoiceRefund(db: any, invoiceId: number, subscriptionId?: number | null) {
  await db.invoice.update({
    where: { id: invoiceId },
    data: {
      nextBillingDate: null,
      nextBillingAmount: null,
      nextInstallmentDate: null,
      nextInstallmentAmount: null,
    },
  });
  if (!subscriptionId) return { cancelled: false }; // not a plan sale: nothing to synchronize
  const invoice = { subscriptionId };
  await db.customerSubscription.update({
    where: { id: invoice.subscriptionId },
    data: { status: SubscriptionStatus.CANCELED, autoRenew: false },
  });
  const links = await db.invoicePayment.findMany({ where: { invoiceId, paymentHistoryId: { not: null } }, select: { paymentHistoryId: true } });
  const ids = links.map((l: any) => l.paymentHistoryId);
  if (ids.length) await db.paymentHistory.updateMany({ where: { id: { in: ids }, status: 'SUCCESS' }, data: { status: 'REFUNDED' } });
  return { cancelled: true, subscriptionId: invoice.subscriptionId };
}
