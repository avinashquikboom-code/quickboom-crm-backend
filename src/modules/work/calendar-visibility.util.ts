import { computeAmounts, pickPosInvoice } from '../customer/customer-plans.util';

const DAY = 24 * 60 * 60 * 1000;
const EPS = 0.01;

/**
 * Of a customer's ACTIVE subscriptions, pick the one that represents "the current plan":
 *  1. a subscription whose [start, end] window covers `now` (latest started wins),
 *  2. otherwise the nearest upcoming one,
 *  3. otherwise the most recently created.
 * Never picks purely by createdAt, so a newer upcoming plan cannot hide the running one.
 */
export function pickPrimarySubscription<T extends { startDate?: any; endDate?: any; createdAt?: any }>(
  subs: T[],
  now: Date = new Date(),
): T | null {
  if (!subs || subs.length === 0) return null;
  const t = now.getTime();
  const start = (s: T) => (s.startDate ? new Date(s.startDate).getTime() : 0);
  const end = (s: T) => (s.endDate ? new Date(s.endDate).getTime() : Infinity);
  const created = (s: T) => (s.createdAt ? new Date(s.createdAt).getTime() : 0);

  const current = subs.filter((s) => start(s) <= t && t <= end(s));
  if (current.length) return [...current].sort((a, b) => start(b) - start(a) || created(b) - created(a))[0];
  const upcoming = subs.filter((s) => start(s) > t);
  if (upcoming.length) return [...upcoming].sort((a, b) => start(a) - start(b))[0];
  return [...subs].sort((a, b) => created(b) - created(a))[0];
}

export interface PaymentGate {
  locked: boolean;
  fullyPaid: boolean;
  /** Schedules after this date are locked (only when `locked`). */
  lockAfter: Date | null;
  basis: string;
}

/**
 * Payment gate for customer-visible schedules, derived from the subscription's own
 * invoice / installment / payment records (not the plan's monthly price).
 *
 * Generation of the calendar is already gated by the partial-payment policy, so a
 * generated calendar is shown. The only remaining lock is the legacy
 * installment (advance) flow: items beyond the first 15 days stay locked until all
 * installments are paid — unless the policy lets the calendar run on partial payment.
 */
export function computePaymentGate(
  sub: any,
  calendarOnPartial: boolean,
): PaymentGate {
  const amounts = computeAmounts(sub, pickPosInvoice(sub));
  const fullyPaid = amounts.balance <= EPS;
  const lockAfter = sub?.startDate ? new Date(new Date(sub.startDate).getTime() + 15 * DAY) : null;
  const locked = !fullyPaid && !calendarOnPartial && amounts.basis === 'INSTALLMENTS' && !!lockAfter;
  return { locked, fullyPaid, lockAfter: locked ? lockAfter : null, basis: amounts.basis };
}
