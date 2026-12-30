import {
  buildLeadProposalEntry,
  buildPosProposalEntry,
  buildSubscriptionEntry,
  selectCanonicalPlanEntries,
  sortEntries,
} from './customer-plans.util';

const NOW = new Date('2026-12-16T10:00:00Z');
const day = (n: number) => new Date(NOW.getTime() + n * 86400000);

const plan = { id: 1, name: 'Growth', code: 'GROWTH', features: [{ name: '12 Reels' }, 'Ads management'] };
const posSub = (over: any = {}, invoice: any = {}) => ({
  id: 10, planId: 1, plan, status: 'ACTIVE', billingCycle: 'MONTHLY', startDate: day(-5), endDate: day(25),
  createdAt: day(-5), proposalId: null, payments: [], installments: [], customPlanOrders: [],
  invoices: [{ id: 5, source: 'POS', status: 'PAID', invoiceNo: 'INV-5', totalAmount: 1180, payments: [{ status: 'CONFIRMED', amount: 1180, refundedAmount: 0 }], ...invoice }],
  ...over,
});

describe('customer my-plans read model', () => {
  it('POS fully paid -> PAID + ACTIVE, no Pay Now', () => {
    const e = buildSubscriptionEntry(posSub(), NOW);
    expect(e).toMatchObject({ source: 'POS', paymentStatus: 'PAID', subscriptionStatus: 'ACTIVE', isActive: true, canPayNow: false, balanceAmount: 0, paidAmount: 1180, totalAmount: 1180 });
    expect(e.features).toEqual(['12 Reels', 'Ads management']);
  });

  it('POS partially paid -> PARTIALLY_PAID, PENDING_PAYMENT (not active), Pay Now for the balance', () => {
    const e = buildSubscriptionEntry(
      posSub({ status: 'PENDING' }, { status: 'PARTIALLY_PAID', payments: [{ status: 'CONFIRMED', amount: 500 }, { status: 'PENDING_VERIFICATION', amount: 300 }], nextInstallmentDate: day(10) }),
      NOW,
    );
    expect(e).toMatchObject({ paymentStatus: 'PARTIALLY_PAID', subscriptionStatus: 'PENDING_PAYMENT', isActive: false, paidAmount: 500, balanceAmount: 680, canPayNow: true });
    expect(e.payAction).toMatchObject({ type: 'BALANCE', subscriptionId: 10, amount: 680 });
    expect(e.nextDueDate).toBe(day(10).toISOString());
  });

  it('POS unpaid -> PAYMENT_PENDING with full outstanding', () => {
    const e = buildSubscriptionEntry(posSub({ status: 'PENDING' }, { status: 'ISSUED', payments: [] }), NOW);
    expect(e).toMatchObject({ paymentStatus: 'PAYMENT_PENDING', paidAmount: 0, balanceAmount: 1180, canPayNow: true });
  });

  it('lists every payment separately; only successful ones have a receipt', () => {
    const e: any = buildSubscriptionEntry(
      posSub({ status: 'PENDING', payments: [
        { id: 1, status: 'SUCCESS', totalAmount: 4999, paymentId: 'POS-5-1', createdAt: day(-2), paymentMethod: 'UPI' },
        { id: 2, status: 'FAILED', totalAmount: 5000, paymentId: 'pay_x', createdAt: day(-1), paymentMethod: 'RAZORPAY' },
        { id: 3, status: 'SUCCESS', totalAmount: 100, paymentId: 'POS-5-3', createdAt: day(0), paymentMethod: 'CASH' },
      ] }, { status: 'PARTIALLY_PAID', totalAmount: 9999, payments: [{ id: 9, status: 'PENDING_VERIFICATION', amount: 50, paymentMethod: 'UPI', paymentDate: day(0) }, { id: 1, status: 'CONFIRMED', amount: 4999, paymentHistoryId: 1 }] }),
      NOW,
    );
    expect(e.payments.map((p: any) => [p.status, p.receiptId])).toEqual([['SUCCESS', 'POS-5-1'], ['FAILED', null], ['SUCCESS', 'POS-5-3'], ['PENDING_VERIFICATION', null]]);
    expect(e.receipts.map((r: any) => r.receiptId)).toEqual(['POS-5-1', 'POS-5-3']);
  });

  it('refunded payment amounts are not counted as received', () => {
    const e = buildSubscriptionEntry(posSub({ status: 'PENDING' }, { payments: [{ status: 'CONFIRMED', amount: 1180, refundedAmount: 1180 }] }), NOW);
    expect(e.paidAmount).toBe(0);
    expect(e.balanceAmount).toBe(1180);
  });

  it('cancelled and expired plans are historical, never active, never payable', () => {
    const cancelled = buildSubscriptionEntry(posSub({ status: 'CANCELED' }, { payments: [] }), NOW);
    expect(cancelled).toMatchObject({ subscriptionStatus: 'CANCELLED', isActive: false, canPayNow: false });
    const expired = buildSubscriptionEntry(posSub({ status: 'ACTIVE', endDate: day(-1) }), NOW);
    expect(expired).toMatchObject({ subscriptionStatus: 'EXPIRED', isActive: false });
  });

  it('canonical financial cases: multiple payments, failed/pending excluded, nextDue clamped to balance', () => {
    const partial = buildSubscriptionEntry(
      posSub(
        { status: 'PENDING' },
        {
          status: 'PARTIALLY_PAID',
          totalAmount: 23598,
          nextInstallmentAmount: 23598,
          nextInstallmentDate: day(15),
          payments: [
            { status: 'CONFIRMED', amount: 5000, refundedAmount: 0 },
            { status: 'CONFIRMED', amount: 3000, refundedAmount: 0 },
            { status: 'FAILED', amount: 15598, refundedAmount: 0 },
            { status: 'PENDING_VERIFICATION', amount: 15598, refundedAmount: 0 },
          ],
        },
      ),
      NOW,
    );
    expect(partial).toMatchObject({
      totalAmount: 23598,
      paidAmount: 8000,
      balanceAmount: 15598,
      nextDueAmount: 15598,
      paymentStatus: 'PARTIALLY_PAID',
    });

    const appPartial = buildSubscriptionEntry(
      {
        id: 25,
        planId: 1,
        plan,
        status: 'ACTIVE',
        billingCycle: 'MONTHLY',
        startDate: day(-1),
        endDate: day(29),
        createdAt: day(-1),
        originalAmount: 23598,
        discountAmount: 0,
        invoices: [],
        installments: [],
        customPlanOrders: [],
        payments: [
          { id: 10, status: 'SUCCESS', totalAmount: 11799, createdAt: day(-1) },
          { id: 11, status: 'FAILED', totalAmount: 11799, createdAt: day(0) },
        ],
      },
      NOW,
    );
    expect(appPartial).toMatchObject({
      totalAmount: 23598,
      paidAmount: 11799,
      balanceAmount: 11799,
      paymentStatus: 'PARTIALLY_PAID',
    });
  });

  it('future-dated active plan is UPCOMING, not ACTIVE', () => {
    expect(buildSubscriptionEntry(posSub({ startDate: day(3) }), NOW).subscriptionStatus).toBe('UPCOMING');
  });

  it('customer app ADVANCE purchase uses installments for the balance and next due', () => {
    const e = buildSubscriptionEntry(
      {
        id: 20, planId: 1, plan, status: 'ACTIVE', billingCycle: 'YEARLY', startDate: day(-2), endDate: day(360), createdAt: day(-2),
        invoices: [], customPlanOrders: [], payments: [{ id: 1, status: 'SUCCESS', totalAmount: 500, createdAt: day(-2) }],
        installments: [
          { installmentNumber: 1, status: 'PAID', totalAmount: 500, paymentHistoryId: 1, paymentHistory: { status: 'SUCCESS' } },
          { installmentNumber: 2, status: 'DUE', totalAmount: 500, dueDate: day(20) },
        ],
      },
      NOW,
    );
    expect(e).toMatchObject({ source: 'CUSTOMER_APP', paymentStatus: 'PARTIALLY_PAID', balanceAmount: 500, nextDueAmount: 500, canPayNow: true });
  });

  it('failed payment with nothing received -> PAYMENT_FAILED + retry', () => {
    const e = buildSubscriptionEntry(
      { id: 30, planId: 1, plan, status: 'PENDING', billingCycle: 'MONTHLY', startDate: day(-1), endDate: day(29), createdAt: day(-1), invoices: [], customPlanOrders: [],
        installments: [{ installmentNumber: 1, status: 'DUE', totalAmount: 1180, dueDate: day(1) }],
        payments: [{ id: 2, status: 'FAILED', totalAmount: 1180, createdAt: day(-1) }] },
      NOW,
    );
    expect(e).toMatchObject({ paymentStatus: 'PAYMENT_FAILED', canRetryPayment: true });
  });

  it('proposal-linked and custom subscriptions are labelled by source', () => {
    expect(buildSubscriptionEntry(posSub({ proposalId: 9 }, { source: 'SUBSCRIPTION' }), NOW).source).toBe('PROPOSAL');
    expect(buildSubscriptionEntry(posSub({ customPlanOrders: [{ id: 1 }] }, { source: 'SUBSCRIPTION' }), NOW).source).toBe('CUSTOM');
  });

  it('a negotiated price on a regular plan (e.g. POS proposal for Basic) is not a Custom Plan and keeps its name', () => {
    const e: any = buildSubscriptionEntry(posSub({ customPrice: 900, plan: { name: 'Basic', code: 'BASIC' } }, { source: 'SUBSCRIPTION' }), NOW);
    expect(e.source).toBe('CUSTOMER_APP');
    expect(e.planName).toBe('Basic');
  });

  describe('proposals', () => {
    const posProposal = (over: any = {}) => ({
      id: 7, proposalNumber: 'POS-7', status: 'SENT', leadId: 1, linkedCustomerId: 3, subtotal: 1000, netTotal: 1000,
      discountType: 'PERCENTAGE', discountValue: 0, discountAmount: 0, currency: 'INR', posDate: day(-1), createdAt: day(-1),
      items: [{ planId: 1, planName: 'Growth', planType: 'MONTHLY', quantity: 1, unitPrice: 1000, lineTotal: 1000, planSnapshot: { planName: 'Growth', billingCycle: 'MONTHLY', features: [{ name: 'Reels' }] } }],
      ...over,
    });

    it('admin POS proposal sent but unpaid -> PAYMENT_PENDING, payable at the POS net total (no GST added)', () => {
      const e: any = buildPosProposalEntry(posProposal());
      expect(e).toMatchObject({ entryType: 'PROPOSAL', paymentStatus: 'PAYMENT_PENDING', subscriptionStatus: 'PROPOSAL_SENT', canPayNow: true, totalAmount: 1000 });
      expect(e.pricing).toMatchObject({ originalPrice: 1000, taxAmount: 0, finalPayable: 1000 });
      expect(e.payAction).toMatchObject({ type: 'POS_PROPOSAL', proposalId: 7 });
    });

    it('paid POS proposal is not listed twice (its subscription is)', () => {
      expect(buildPosProposalEntry(posProposal({ status: 'PAID' }))).toBeNull();
    });

    it('expired POS proposal is historical and not payable', () => {
      const e: any = buildPosProposalEntry(posProposal({ status: 'EXPIRED' }));
      expect(e).toMatchObject({ subscriptionStatus: 'EXPIRED', canPayNow: false, payAction: null, balanceAmount: 0 });
    });

    it('lead proposal: payable until validUntil, expired after, hidden once paid', () => {
      const base = { id: 4, planId: 1, planName: 'Pro', agreedPrice: 1000, billingCycle: 'MONTHLY', status: 'SENT', alreadyPaid: false, validUntil: '2026-12-31', features: [] };
      expect(buildLeadProposalEntry(base, NOW)).toMatchObject({ canPayNow: true, totalAmount: 1180, subscriptionStatus: 'PROPOSAL_SENT' });
      expect(buildLeadProposalEntry({ ...base, validUntil: '2026-12-01' }, NOW)).toMatchObject({ canPayNow: false, subscriptionStatus: 'EXPIRED' });
      expect(buildLeadProposalEntry({ ...base, alreadyPaid: true }, NOW)).toBeNull();
    });
  });

  it('multiple plans: open/active first, history last', () => {
    const list = sortEntries([
      { subscriptionStatus: 'CANCELLED', purchaseDate: day(-1).toISOString() },
      { subscriptionStatus: 'ACTIVE', purchaseDate: day(-9).toISOString() },
      { subscriptionStatus: 'PROPOSAL_SENT', purchaseDate: day(-2).toISOString() },
      { subscriptionStatus: 'EXPIRED', purchaseDate: day(-3).toISOString() },
    ]);
    expect(list.map((x) => x.subscriptionStatus)).toEqual(['ACTIVE', 'PROPOSAL_SENT', 'EXPIRED', 'CANCELLED']);
  });

  it('selectCanonicalPlanEntries returns all valid POS and app subscriptions, and excludes cancelled/expired/duplicate cards', () => {
    const pos1 = buildSubscriptionEntry(posSub({ id: 101, createdAt: day(-1) }), NOW);
    const pos2 = buildSubscriptionEntry(posSub({ id: 105, planId: 2, plan: { id: 2, name: 'Premium', code: 'PREMIUM', features: [] }, createdAt: day(-1) }), NOW);
    const app = buildSubscriptionEntry(
      { id: 102, planId: 1, plan, status: 'ACTIVE', billingCycle: 'MONTHLY', startDate: day(-2), endDate: day(28), createdAt: day(0), invoices: [], customPlanOrders: [], payments: [{ id: 1, status: 'SUCCESS', totalAmount: 999, createdAt: day(0) }], installments: [] },
      NOW,
    );
    const expired = buildSubscriptionEntry(posSub({ id: 103, status: 'ACTIVE', endDate: day(-1) }), NOW);
    const cancelled = buildSubscriptionEntry(posSub({ id: 104, status: 'CANCELED' }), NOW);

    // 1. Multiple POS plans + App subscription -> all valid subscriptions returned (deduplicated)
    expect(selectCanonicalPlanEntries([app, pos1, pos2, pos1, expired, cancelled]).map((x) => x.subscriptionId)).toEqual([102, 101, 105]);

    // 2. Two POS plans only -> both returned
    expect(selectCanonicalPlanEntries([pos1, pos2, expired, cancelled]).map((x) => x.subscriptionId)).toEqual([101, 105]);

    // 3. Five POS plans -> all five returned
    const fivePos = [1, 2, 3, 4, 5].map((n) =>
      buildSubscriptionEntry(posSub({ id: 200 + n, planId: n, createdAt: day(-n) }), NOW),
    );
    expect(selectCanonicalPlanEntries(fivePos).map((x) => x.subscriptionId)).toEqual([201, 202, 203, 204, 205]);

    // 4. Only expired/cancelled exist -> empty
    expect(selectCanonicalPlanEntries([expired, cancelled])).toEqual([]);
  });
});
