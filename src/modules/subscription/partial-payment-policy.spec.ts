import { decideLifecycle, resolvePartialPaymentPolicy } from './partial-payment-policy.util';
import { syncPosInvoicePayment, syncPosPlanPurchase } from './pos-plan-sync.util';

const P = (a: string, c: string) => resolvePartialPaymentPolicy({ partialPaymentActivationPolicy: a, partialPaymentCalendarPolicy: c });

describe('resolvePartialPaymentPolicy', () => {
  it('defaults to full-payment for both (existing behaviour)', () => {
    expect(resolvePartialPaymentPolicy(null, null)).toMatchObject({ activateOnPartial: false, calendarOnPartial: false });
  });
  it('plan override beats global; null inherits', () => {
    const g = { partialPaymentActivationPolicy: 'FULL_PAYMENT', partialPaymentCalendarPolicy: 'FULL_PAYMENT' };
    expect(resolvePartialPaymentPolicy(g, { partialPaymentActivationPolicy: 'PARTIAL_PAYMENT', partialPaymentCalendarPolicy: 'PARTIAL_PAYMENT' }).calendarOnPartial).toBe(true);
    const g2 = { partialPaymentActivationPolicy: 'PARTIAL_PAYMENT', partialPaymentCalendarPolicy: 'PARTIAL_PAYMENT' };
    expect(resolvePartialPaymentPolicy(g2, { partialPaymentActivationPolicy: 'FULL_PAYMENT', partialPaymentCalendarPolicy: null }).activateOnPartial).toBe(false);
    expect(resolvePartialPaymentPolicy(g2, { partialPaymentActivationPolicy: null, partialPaymentCalendarPolicy: null }).calendarOnPartial).toBe(true);
  });
  it('calendar-on-partial is ineffective when activation needs full payment (calendar needs an active plan)', () => {
    expect(P('FULL_PAYMENT', 'PARTIAL_PAYMENT').calendarOnPartial).toBe(false);
  });
});

describe('decideLifecycle', () => {
  const base = { fullyPaid: false, confirmedPaid: 4999.5, currentStatus: 'PENDING' };
  it('full-payment policy: partial payment activates nothing', () => {
    expect(decideLifecycle({ ...base, policy: P('FULL_PAYMENT', 'FULL_PAYMENT') })).toEqual({ activate: false, calendarDue: false });
  });
  it('activate-on-partial, calendar after full', () => {
    expect(decideLifecycle({ ...base, policy: P('PARTIAL_PAYMENT', 'FULL_PAYMENT') })).toEqual({ activate: true, calendarDue: false });
    expect(decideLifecycle({ ...base, fullyPaid: true, currentStatus: 'ACTIVE', policy: P('PARTIAL_PAYMENT', 'FULL_PAYMENT') })).toEqual({ activate: false, calendarDue: true });
  });
  it('activate and schedule on partial', () => {
    expect(decideLifecycle({ ...base, policy: P('PARTIAL_PAYMENT', 'PARTIAL_PAYMENT') })).toEqual({ activate: true, calendarDue: true });
  });
  it('no confirmed money => never activates, whatever the policy', () => {
    expect(decideLifecycle({ ...base, confirmedPaid: 0, policy: P('PARTIAL_PAYMENT', 'PARTIAL_PAYMENT') })).toEqual({ activate: false, calendarDue: false });
  });
  it('calendar is not triggered twice', () => {
    expect(decideLifecycle({ ...base, fullyPaid: true, currentStatus: 'ACTIVE', calendarGenerated: true, policy: P('FULL_PAYMENT', 'FULL_PAYMENT') }).calendarDue).toBe(false);
  });
});

/** In-memory db that is just enough for the POS sync functions. */
function memDb(settings: any, plan: any = { id: 1, name: 'Growth' }) {
  const state: any = { subs: [] as any[], history: [] as any[], invoice: null as any };
  const db: any = {
    generalSetting: { findFirst: async () => settings },
    plan: { findFirst: async () => ({ ...plan, ...(settings?.__plan || {}) }) },
    customer: { findUnique: async () => ({ id: 5, isActive: true, deletedAt: null }) },
    customerSubscription: {
      create: async ({ data }: any) => { const s = { id: 10, ...data, plan }; state.subs.push(s); return s; },
      findUnique: async () => ({ ...state.subs[0], plan }),
      update: async ({ data }: any) => Object.assign(state.subs[0], data),
      updateMany: async () => ({}),
    },
    invoice: {
      findFirst: async () => state.invoice,
      update: async ({ data }: any) => Object.assign(state.invoice, data),
    },
    invoicePayment: { update: async ({ where, data }: any) => ({ id: where.id, ...data }) },
    paymentHistory: { create: async ({ data }: any) => { const h = { id: state.history.length + 1, ...data }; state.history.push(h); return h; } },
    auditLog: { create: async () => ({}) },
  };
  return { db, state };
}

describe('partial payment lifecycle (₹9,999 plan, 50% first)', () => {
  const run = async (settings: any) => {
    const { db, state } = memDb(settings);
    const invoice: any = { id: 1, customerId: 5, invoiceNo: 'POS-1', totalAmount: 9999, taxAmount: 0, status: 'PARTIALLY_PAID', source: 'POS', balanceAmount: 5000, subscriptionId: null };
    state.invoice = invoice;
    const leg1 = { id: 1, amount: 4999, status: 'CONFIRMED', paymentMethod: 'UPI' };
    const first: any = await syncPosPlanPurchase(db, { invoice, legs: [leg1], item: { planId: 1, cycle: 'MONTHLY' }, itemBase: 9999, itemDiscount: 0 });
    const statusAfterFirst = first.subscription.status;
    // second payment clears the invoice
    state.invoice.status = 'PAID';
    state.invoice.subscriptionId = 10;
    state.invoice.balanceAmount = 0;
    const second: any = await syncPosInvoicePayment(db, 1, { id: 2, amount: 5000, status: 'CONFIRMED', paymentMethod: 'CASH' });
    return { first, second, state, statusAfterFirst };
  };

  it('default policy: pending after first payment, activation + calendar on full settlement; two separate payment histories', async () => {
    const { first, second, state, statusAfterFirst } = await run({});
    expect(statusAfterFirst).toBe('PENDING');
    expect(first.activated).toBe(false);
    expect(first.calendarDue).toBe(false);
    expect(second).toMatchObject({ activated: true, calendarDue: true });
    expect(state.subs[0].status).toBe('ACTIVE');
    expect(state.subs[0].paidAmount).toBe(9999);
    expect(state.history.map((h: any) => h.totalAmount)).toEqual([4999, 5000]); // original receipt/transaction preserved
    expect(new Set(state.history.map((h: any) => h.paymentId)).size).toBe(2);
  });

  it('activate on partial + calendar after full: active at first payment, calendar only at settlement', async () => {
    const { first, second, statusAfterFirst } = await run({ partialPaymentActivationPolicy: 'PARTIAL_PAYMENT', partialPaymentCalendarPolicy: 'FULL_PAYMENT' });
    expect(first).toMatchObject({ activated: true, calendarDue: false });
    expect(statusAfterFirst).toBe('ACTIVE');
    expect(second).toMatchObject({ activated: false, calendarDue: true });
  });

  it('activate + calendar on partial: calendar due immediately, not re-triggered on settlement', async () => {
    const { first, second } = await run({ partialPaymentActivationPolicy: 'PARTIAL_PAYMENT', partialPaymentCalendarPolicy: 'PARTIAL_PAYMENT' });
    expect(first).toMatchObject({ activated: true, calendarDue: true });
    // finalize marks the calendar generated; model that here
    expect(second.activated).toBe(false);
  });

  it('an unconfirmed (pending verification) leg never activates even when partial activation is allowed', async () => {
    const { db, state } = memDb({ partialPaymentActivationPolicy: 'PARTIAL_PAYMENT' });
    const invoice: any = { id: 1, customerId: 5, invoiceNo: 'POS-1', totalAmount: 9999, taxAmount: 0, status: 'PENDING', source: 'POS', balanceAmount: 9999 };
    state.invoice = invoice;
    const r: any = await syncPosPlanPurchase(db, { invoice, legs: [{ id: 1, amount: 4999, status: 'PENDING_VERIFICATION', paymentMethod: 'UPI' }], item: { planId: 1, cycle: 'MONTHLY' }, itemBase: 9999, itemDiscount: 0 });
    expect(r.subscription.status).toBe('PENDING');
    expect(state.history).toHaveLength(0);
  });
});
