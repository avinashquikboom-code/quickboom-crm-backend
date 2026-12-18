import * as crypto from 'crypto';
import { PaymentService } from '../payment/payment.service';
import { InstallmentService } from '../subscription/installment.service';
import { LeadService } from '../lead/lead.service';
import { CustomerService } from '../customer/customer.service';
import { buildPosProposalOffer, findCustomerPosProposal } from './pos-proposal-offer';

/**
 * Admin POS proposal -> CLOSED_WON customer -> Customer App offer -> Razorpay payment.
 * In-memory Prisma fake; no network, no real gateway, no messages.
 */

type Row = Record<string, any>;

function matchValue(value: any, cond: any): boolean {
  if (cond === null) return value === null || value === undefined;
  if (cond instanceof Date) return value instanceof Date && value.getTime() === cond.getTime();
  if (typeof cond !== 'object') return value === cond;
  if ('in' in cond) return cond.in.includes(value);
  if ('not' in cond) return !matchValue(value, cond.not);
  if ('equals' in cond) return String(value ?? '').toLowerCase() === String(cond.equals).toLowerCase();
  if ('lte' in cond || 'gte' in cond) {
    const t = value instanceof Date ? value.getTime() : new Date(value).getTime();
    return (!('lte' in cond) || t <= new Date(cond.lte).getTime()) && (!('gte' in cond) || t >= new Date(cond.gte).getTime());
  }
  return true; // relation filters are not modelled
}

function matches(row: Row, where: any = {}): boolean {
  return Object.entries(where || {}).every(([key, cond]) => {
    if (key === 'OR') return (cond as any[]).some((c) => matches(row, c));
    if (key === 'AND') return (Array.isArray(cond) ? cond : [cond]).every((c) => matches(row, c));
    if (key === 'NOT') return !matches(row, cond);
    return matchValue(row[key], cond);
  });
}

function createDb() {
  const tables: Record<string, Row[]> = {};
  const ids: Record<string, number> = {};
  const table = (name: string) => (tables[name] ||= []);
  const withIncludes = (name: string, row: Row | null, include?: any) => {
    if (!row) return null;
    const out: Row = { ...row };
    if (include?.plan && row.planId != null) out.plan = table('plan').find((p) => p.id === row.planId) || null;
    if (include?.items && name === 'posProposal') out.items = table('posProposalItem').filter((i) => i.proposalId === row.id);
    if (include?.installments) out.installments = [];
    return out;
  };
  const sortRows = (rows: Row[], orderBy: any) => {
    const order = (Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : []).map((o) => Object.entries(o)[0]);
    return [...rows].sort((a, b) => {
      for (const [k, dir] of order as [string, string][]) {
        const av = a[k] instanceof Date ? a[k].getTime() : a[k];
        const bv = b[k] instanceof Date ? b[k].getTime() : b[k];
        if (av === bv) continue;
        return (av > bv ? 1 : -1) * (dir === 'desc' ? -1 : 1);
      }
      return 0;
    });
  };
  const delegate = (name: string) => ({
    findFirst: jest.fn(async (args: any = {}) => withIncludes(name, sortRows(table(name).filter((r) => matches(r, args.where)), args.orderBy)[0] || null, args.include)),
    findUnique: jest.fn(async (args: any = {}) => withIncludes(name, table(name).find((r) => matches(r, args.where)) || null, args.include)),
    findMany: jest.fn(async (args: any = {}) => sortRows(table(name).filter((r) => matches(r, args.where)), args.orderBy).map((r) => withIncludes(name, r, args.include))),
    count: jest.fn(async (args: any = {}) => table(name).filter((r) => matches(r, args.where)).length),
    create: jest.fn(async ({ data, include }: any) => {
      const { items, ...rest } = data;
      const row: Row = { id: (ids[name] = (ids[name] || 0) + 1), createdAt: new Date(), updatedAt: new Date(), deletedAt: null, ...rest };
      table(name).push(row);
      if (items?.create) for (const item of items.create) table('posProposalItem').push({ id: table('posProposalItem').length + 1, proposalId: row.id, ...item });
      return withIncludes(name, row, include);
    }),
    update: jest.fn(async ({ where, data, include }: any) => {
      const row = table(name).find((r) => matches(r, where));
      if (!row) throw new Error(`${name} not found`);
      Object.assign(row, data, { updatedAt: new Date() });
      return withIncludes(name, row, include);
    }),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const rows = table(name).filter((r) => matches(r, where));
      rows.forEach((r) => Object.assign(r, data, { updatedAt: new Date() }));
      return { count: rows.length };
    }),
    deleteMany: jest.fn(async ({ where }: any) => {
      const keep = table(name).filter((r) => !matches(r, where));
      const count = table(name).length - keep.length;
      tables[name] = keep;
      return { count };
    }),
    upsert: jest.fn(async () => ({})),
  });
  const prisma: any = new Proxy(
    { $executeRaw: jest.fn(async () => 1), $queryRaw: jest.fn(async () => []) },
    {
      get(target: any, prop: string) {
        if (prop in target) return target[prop];
        if (prop === '$transaction') return async (fn: any) => fn(prisma);
        if (typeof prop !== 'string' || prop.startsWith('$') || prop === 'then') return undefined;
        return (target[prop] = delegate(prop));
      },
    },
  );
  const seed = (name: string, row: Row) => {
    const full = { createdAt: new Date(), updatedAt: new Date(), deletedAt: null, ...row };
    table(name).push(full);
    ids[name] = Math.max(ids[name] || 0, Number(row.id) || 0);
    return full;
  };
  return { prisma, tables: table, seed };
}

const KEY_SECRET = 'test_key_secret';
const sign = (orderId: string, paymentId: string) =>
  crypto.createHmac('sha256', KEY_SECRET).update(`${orderId}|${paymentId}`).digest('hex');

describe('Admin POS proposal -> customer subscription flow', () => {
  let db: ReturnType<typeof createDb>;
  let payment: PaymentService;
  let scheduleService: any;
  let workService: any;
  let orders: Map<string, any>;

  // Test data mirrors the reported scenario; production code never hardcodes plans or prices.
  const halfYearlyPrice = 54000;
  const discountAmount = 5400; // 10%
  const netTotal = 48600;
  const tax = 0; // POS net total is final: no GST at checkout

  const seedScenario = (overrides: Row = {}) => {
    db.seed('plan', { id: 5, name: 'Premium Growth Plan', code: 'PREMIUM_GROWTH', isActive: true, monthlyPrice: 10000, halfYearlyPrice: 99999, yearlyPrice: 100000, features: {}, userLimit: 10, leadLimit: 500, storageLimit: null });
    db.seed('lead', { id: 300, customerId: 1, firstName: 'Asha', email: 'asha@client.example' });
    db.seed('customer', { id: 152, name: 'Client Co', leadId: 300, isActive: true, email: 'asha@client.example' });
    db.seed('user', { id: 900, customerId: 152, email: 'asha@client.example' });
    const proposal = db.seed('posProposal', {
      id: 41, proposalNumber: 'POS-20261208-1234', tenantId: 1, leadId: 300, linkedCustomerId: null,
      customerName: 'Client Co', posDate: new Date('2026-12-01'), subtotal: halfYearlyPrice, discountType: 'PERCENTAGE',
      discountValue: 10, discountAmount, netTotal, currency: 'INR', status: 'SENT', createdAt: new Date('2026-12-01T10:00:00Z'),
      ...overrides,
    });
    db.seed('posProposalItem', {
      id: 1, proposalId: 41, planId: 5, planName: 'Premium Growth Plan', planType: 'HALF_YEARLY', quantity: 1,
      unitPrice: halfYearlyPrice, lineTotal: halfYearlyPrice,
      planSnapshot: {
        planId: 5, planName: 'Premium Growth Plan', billingCycle: 'HALF_YEARLY', billingCycleLabel: 'Half-Yearly', durationMonths: 6,
        planPrice: halfYearlyPrice, code: 'PREMIUM_GROWTH', description: 'Growth marketing package', userLimit: 10, leadLimit: 500,
        storageQuota: '5 GB', features: ['12 Reels per month', '20 Posts per month'],
      },
    });
    return proposal;
  };

  beforeEach(() => {
    db = createDb();
    orders = new Map();
    scheduleService = { generateSchedulesForSubscription: jest.fn(async () => undefined) };
    workService = { generatePlanSchedules: jest.fn(async () => undefined) };
    const integration: any = {
      getRazorpayConfig: jest.fn(async () => ({ isConfigured: true, isEnabled: true, keyId: 'rzp_test_x', keySecret: KEY_SECRET, webhookSecret: 'wh', environment: 'test' })),
    };
    payment = new PaymentService(db.prisma, scheduleService, workService, integration);
    jest.spyOn(payment as any, 'getRazorpayClient').mockResolvedValue({
      config: { keyId: 'rzp_test_x', environment: 'test', source: 'test' },
      instance: {
        orders: {
          create: jest.fn(async (payload: any) => {
            const id = `order_${orders.size + 1}`;
            orders.set(id, { id, status: 'created', ...payload });
            return orders.get(id);
          }),
          fetch: jest.fn(async (id: string) => orders.get(id)),
        },
      },
    });
  });

  const user = { id: 900, customerId: 152 };
  const convert = () => {
    const leads = Object.create(LeadService.prototype);
    leads.prisma = db.prisma;
    return leads.linkPosProposalsToConvertedCustomer(300, 152);
  };

  it('CLOSED_WON links and accepts the sent proposal without creating a subscription', async () => {
    seedScenario();
    const result = await convert();
    expect(result).toMatchObject({ status: 'ACCEPTED', posProposalId: 41, linkedProposalIds: [41] });
    expect(db.tables('posProposal')[0]).toMatchObject({ status: 'ACCEPTED', linkedCustomerId: 152 });
    expect(db.tables('customerSubscription')).toHaveLength(0);
    expect(db.tables('leadActivityTimeline')[0].action).toBe('POS_PROPOSAL_ACCEPTED');
    // Idempotent on repeated WON updates.
    expect(await convert()).toMatchObject({ status: 'ACCEPTED', linkedProposalIds: [] });
  });

  it('customer offer API returns the exact saved proposal plan, cycle and amounts', async () => {
    seedScenario();
    await convert();
    const svc = Object.create(CustomerService.prototype);
    svc.prisma = db.prisma;
    const res = await svc.getCustomerPosProposalOffer(152);
    expect(res.data).toMatchObject({
      proposalId: 41, proposalNumber: 'POS-20261208-1234', status: 'ACCEPTED', planId: 5, planName: 'Premium Growth Plan',
      billingCycle: 'HALF_YEARLY', billingCycleLabel: 'Half-Yearly', durationMonths: 6, originalPrice: halfYearlyPrice,
      discountType: 'PERCENTAGE', discountAmount, finalPayableAmount: netTotal, taxAmount: tax, totalWithTax: netTotal + tax,
      paymentStatus: 'PENDING', payable: true, features: ['12 Reels per month', '20 Posts per month'],
      quotas: { userLimit: 10, leadLimit: 500, storageQuota: '5 GB' },
    });
    // Another customer never sees it.
    db.seed('customer', { id: 153, name: 'Other', leadId: 301, isActive: true });
    expect((await svc.getCustomerPosProposalOffer(153)).data).toBeNull();
  });

  it('renewal status shows the pending proposal instead of a ₹0 "renewal failed"', async () => {
    const installments = new InstallmentService(db.prisma);
    jest.spyOn(installments, 'getCustomerInstallmentSummary').mockResolvedValue(null as any);
    db.seed('customer', { id: 160, name: 'No proposal', leadId: null, isActive: true });
    const none = (await installments.getRenewalStatus(160)).data;
    expect(none).toMatchObject({ status: 'NO_SUBSCRIPTION', newPlanRequired: false, originalPlanValue: null });

    seedScenario();
    await convert();
    const pending = (await installments.getRenewalStatus(152)).data as any;
    expect(pending).toMatchObject({
      status: 'PENDING_PAYMENT', newPlanRequired: false, planName: 'Premium Growth Plan', posProposalId: 41,
      originalPlanValue: netTotal, totalAmount: netTotal + tax, pendingAmount: netTotal + tax, paidAmount: 0,
    });
  });

  it('pays the proposal snapshot, activates once, marks it PAID and generates the calendar', async () => {
    seedScenario();
    await convert();
    const order = await payment.createRazorpayOrder(user, { posProposalId: 41, planId: 999, billingCycle: 'MONTHLY' as any } as any);
    expect(order).toMatchObject({ amount: (netTotal + tax) * 100, billingCycle: 'HALF_YEARLY', planId: 5, posProposalId: 41 });
    expect(orders.get(order.orderId).notes).toMatchObject({ customerId: '152', posProposalId: '41', planId: '5' });

    const verifyDto: any = {
      razorpay_order_id: order.orderId, razorpay_payment_id: 'pay_1', razorpay_signature: sign(order.orderId, 'pay_1'),
      posProposalId: 41, planId: 999, billingCycle: 'MONTHLY', activationDate: '2026-12-08',
    };
    await payment.verifyRazorpayPayment(user, verifyDto);

    const subs = db.tables('customerSubscription');
    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({ customerId: 152, planId: 5, status: 'ACTIVE', billingCycle: 'HALF_YEARLY', customPrice: netTotal, duration: 6 });
    const months = (subs[0].endDate.getFullYear() - subs[0].startDate.getFullYear()) * 12 + subs[0].endDate.getMonth() - subs[0].startDate.getMonth();
    expect(months).toBe(6);
    expect(db.tables('paymentHistory')).toHaveLength(1);
    expect(db.tables('paymentHistory')[0]).toMatchObject({ totalAmount: netTotal + tax, status: 'SUCCESS', subscriptionId: subs[0].id });
    expect(db.tables('posProposal')[0].status).toBe('PAID');
    expect(db.tables('leadActivityTimeline').map((t) => t.action)).toContain('POS_PROPOSAL_PAID');
    expect(scheduleService.generateSchedulesForSubscription).toHaveBeenCalledWith(subs[0].id);
    expect(workService.generatePlanSchedules).toHaveBeenCalledWith(152, subs[0].id);

    // Duplicate client verify and duplicate webhook: no second payment or subscription.
    await payment.verifyRazorpayPayment(user, verifyDto);
    const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_1', order_id: order.orderId, amount: (netTotal + tax) * 100, notes: orders.get(order.orderId).notes } } } });
    await payment.handleWebhook(body, crypto.createHmac('sha256', 'wh').update(body).digest('hex'));
    expect(db.tables('paymentHistory')).toHaveLength(1);
    expect(db.tables('customerSubscription')).toHaveLength(1);

    // A paid proposal cannot be paid again.
    await expect(payment.createRazorpayOrder(user, { posProposalId: 41 } as any)).rejects.toThrow('already been recorded');
  });

  it('webhook alone activates at the proposal price (client verify never arrived)', async () => {
    seedScenario();
    await convert();
    const order = await payment.createRazorpayOrder(user, { posProposalId: 41 } as any);
    const notes = orders.get(order.orderId).notes;
    const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_wh', order_id: order.orderId, amount: (netTotal + tax) * 100, notes } } } });
    await payment.handleWebhook(body, crypto.createHmac('sha256', 'wh').update(body).digest('hex'));
    expect(db.tables('customerSubscription')[0]).toMatchObject({ planId: 5, status: 'ACTIVE', billingCycle: 'HALF_YEARLY', customPrice: netTotal, duration: 6 });
    expect(db.tables('paymentHistory')[0]).toMatchObject({ totalAmount: netTotal + tax, planName: 'Premium Growth Plan' });
    expect(db.tables('posProposal')[0].status).toBe('PAID');
  });

  it('rejects failed, mismatched, partial and closed-proposal payments without activating', async () => {
    seedScenario();
    await convert();
    await expect(payment.createRazorpayOrder(user, { posProposalId: 41, paymentOption: 'ADVANCE' } as any)).rejects.toThrow('in full');
    const order = await payment.createRazorpayOrder(user, { posProposalId: 41 } as any);

    // Failed payment: bad signature -> nothing activated, proposal still payable (safe retry).
    await expect(payment.verifyRazorpayPayment(user, { razorpay_order_id: order.orderId, razorpay_payment_id: 'pay_x', razorpay_signature: 'bad', posProposalId: 41 } as any)).rejects.toThrow('signature');
    // Paying a cheaper order but claiming this proposal is refused.
    orders.set('order_cheap', { id: 'order_cheap', amount: 100, notes: { customerId: '152', planId: '5' } });
    await expect(payment.verifyRazorpayPayment(user, { razorpay_order_id: 'order_cheap', razorpay_payment_id: 'pay_c', razorpay_signature: sign('order_cheap', 'pay_c'), posProposalId: 41 } as any)).rejects.toThrow('does not match');
    expect(db.tables('customerSubscription')).toHaveLength(0);
    expect(db.tables('posProposal')[0].status).toBe('ACCEPTED');

    db.tables('posProposal')[0].status = 'EXPIRED';
    await expect(payment.createRazorpayOrder(user, { posProposalId: 41 } as any)).rejects.toThrow('expired');
  });

  it('with multiple proposals uses the accepted one and ignores superseded or foreign ones', async () => {
    seedScenario({ createdAt: new Date('2026-12-02T10:00:00Z') });
    db.seed('posProposal', { id: 40, proposalNumber: 'POS-OLD', tenantId: 1, leadId: 300, linkedCustomerId: null, subtotal: 1000, discountAmount: 0, netTotal: 1000, status: 'SENT', createdAt: new Date('2026-11-01T10:00:00Z') });
    db.seed('posProposal', { id: 39, proposalNumber: 'POS-FOREIGN', tenantId: 1, leadId: 300, linkedCustomerId: 999, subtotal: 1, discountAmount: 0, netTotal: 1, status: 'ACCEPTED' });
    await convert();
    const current = await findCustomerPosProposal(db.prisma, 152);
    expect(current.id).toBe(41);
    expect(db.tables('posProposal').find((p) => p.id === 40).status).toBe('SENT');
    expect(db.tables('posProposal').find((p) => p.id === 39).linkedCustomerId).toBe(999);
    await expect(payment.createRazorpayOrder(user, { posProposalId: 40 } as any)).rejects.toThrow('not the current proposal');
  });

  it('a customer with an existing subscription ends with one ACTIVE subscription on the proposal plan', async () => {
    seedScenario();
    db.seed('plan', { id: 2, name: 'Starter', code: 'STARTER', isActive: true, monthlyPrice: 1000, yearlyPrice: 10000, features: {} });
    db.seed('customerSubscription', { id: 70, customerId: 152, planId: 2, status: 'EXPIRED', billingCycle: 'MONTHLY', startDate: new Date('2026-10-01'), endDate: new Date('2026-11-01'), autoRenew: true });
    await convert();
    const order = await payment.createRazorpayOrder(user, { posProposalId: 41 } as any);
    await payment.verifyRazorpayPayment(user, { razorpay_order_id: order.orderId, razorpay_payment_id: 'pay_e', razorpay_signature: sign(order.orderId, 'pay_e'), posProposalId: 41 } as any);
    const active = db.tables('customerSubscription').filter((s) => s.status === 'ACTIVE');
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({ planId: 5, billingCycle: 'HALF_YEARLY', customPrice: netTotal });
  });

  it('zero-amount proposals are never offered for checkout', async () => {
    seedScenario({ netTotal: 0 });
    const offer = buildPosProposalOffer(await findCustomerPosProposal(db.prisma, 152));
    expect(offer).toMatchObject({ payable: false, finalPayableAmount: null, totalWithTax: null });
    await expect(payment.createRazorpayOrder(user, { posProposalId: 41 } as any)).rejects.toThrow('unavailable');
  });

  it('reconciliation reports in dry run and links/accepts only by lead ID when applied', async () => {
    seedScenario();
    const svc = Object.create(CustomerService.prototype);
    svc.prisma = db.prisma;
    const admin = { id: 1, role: 'SUPER_ADMIN', roles: ['SUPER_ADMIN'], isSuperAdmin: true };
    const dry = await svc.reconcilePosProposalLinks(admin, true);
    expect(dry.results[0]).toMatchObject({ customerId: 152, issues: expect.arrayContaining(['PROPOSAL_NOT_LINKED', 'ACCEPTED_PROPOSAL_MISSING']), actions: ['WOULD_LINK 41', 'WOULD_ACCEPT 41'] });
    expect(db.tables('posProposal')[0]).toMatchObject({ status: 'SENT', linkedCustomerId: null });
    await svc.reconcilePosProposalLinks(admin, false);
    expect(db.tables('posProposal')[0]).toMatchObject({ status: 'ACCEPTED', linkedCustomerId: 152 });
    expect((await svc.reconcilePosProposalLinks(admin, true)).results).toHaveLength(0);
    expect(db.tables('customerSubscription')).toHaveLength(0);
  });
});
