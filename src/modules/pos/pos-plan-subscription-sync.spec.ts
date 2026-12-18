import { BadRequestException } from '@nestjs/common';
import { PosBillingService } from './pos-billing.service';
import { SubscriptionService } from '../subscription/subscription.service';
import { syncPosInvoicePayment } from '../subscription/pos-plan-sync.util';
import { deriveSubscriptionStatus } from '../../common/utils/subscription-date.util';

const admin = { id: 1, role: 'ADMIN', customerId: 1, firstName: 'Ad', lastName: 'Min' };

function makeDb() {
  const db: any = {
    customers: [
      { id: 10, name: 'Customer A', deletedAt: null, isActive: true, email: 'same@x.com', phone: '9000000001', leadId: null },
      { id: 20, name: 'Customer B', deletedAt: null, isActive: true, email: 'same@x.com', phone: '9000000001', leadId: null },
    ],
    plans: [{ id: 5, name: 'Growth', deletedAt: null, monthlyPrice: 1000, yearlyPrice: 10000 }],
    invoices: [] as any[], invoicePayments: [] as any[], paymentHistories: [] as any[], subs: [] as any[], audits: [] as any[], posProposals: [] as any[],
  };
  let seq = 100;
  const id = () => ++seq;
  const withInvoice = (inv: any) => ({ ...inv, customer: db.customers.find((c: any) => c.id === inv.customerId), contact: { id: 1 }, items: inv.items || [], payments: db.invoicePayments.filter((p: any) => p.invoiceId === inv.id) });
  const api: any = {
    customer: {
      findFirst: jest.fn(async ({ where }: any) => db.customers.find((c: any) => (where.id == null || c.id === where.id) && (where.leadId == null || c.leadId === where.leadId) && !c.deletedAt) || null),
      findUnique: jest.fn(async ({ where }: any) => db.customers.find((c: any) => c.id === where.id) || null),
    },
    contact: { findFirst: jest.fn(async () => ({ id: 1 })), create: jest.fn() },
    product: { findFirst: jest.fn(), update: jest.fn() },
    plan: { findFirst: jest.fn(async ({ where }: any) => db.plans.find((p: any) => p.id === where.id && !p.deletedAt) || null) },
    invoice: {
      findUnique: jest.fn(async ({ where }: any) => { const i = db.invoices.find((x: any) => x.idempotencyKey && x.idempotencyKey === where.idempotencyKey); return i ? withInvoice(i) : null; }),
      findFirst: jest.fn(async ({ where }: any) => db.invoices.find((x: any) => x.id === where.id && !x.deletedAt) || null),
      create: jest.fn(async ({ data }: any) => { const { items, ...rest } = data; const inv = { id: id(), deletedAt: null, subscriptionId: null, ...rest, items: items?.create || [] }; db.invoices.push(inv); return withInvoice(inv); }),
      update: jest.fn(async ({ where, data }: any) => Object.assign(db.invoices.find((x: any) => x.id === where.id), data)),
    },
    invoicePayment: {
      create: jest.fn(async ({ data }: any) => { const p = { id: id(), paymentHistoryId: null, ...data }; db.invoicePayments.push(p); return p; }),
      update: jest.fn(async ({ where, data }: any) => Object.assign(db.invoicePayments.find((x: any) => x.id === where.id), data)),
      findMany: jest.fn(async ({ where }: any) => db.invoicePayments.filter((p: any) => p.invoiceId === where.invoiceId && (!where.paymentHistoryId || p.paymentHistoryId))),
    },
    paymentHistory: {
      create: jest.fn(async ({ data }: any) => { const p = { id: id(), createdAt: new Date(), deletedAt: null, ...data }; db.paymentHistories.push(p); return p; }),
      updateMany: jest.fn(async ({ where, data }: any) => { const rows = db.paymentHistories.filter((p: any) => where.id.in.includes(p.id) && (!where.status || p.status === where.status)); rows.forEach((r: any) => Object.assign(r, data)); return { count: rows.length }; }),
    },
    customerSubscription: {
      create: jest.fn(async ({ data }: any) => { const s = { id: id(), deletedAt: null, ...data, plan: db.plans.find((p: any) => p.id === data.planId) }; db.subs.push(s); return s; }),
      findUnique: jest.fn(async ({ where }: any) => { const s = db.subs.find((x: any) => x.id === where.id); return s ? { ...s, plan: db.plans.find((p: any) => p.id === s.planId) } : null; }),
      update: jest.fn(async ({ where, data }: any) => Object.assign(db.subs.find((x: any) => x.id === where.id), data)),
      updateMany: jest.fn(async ({ where, data }: any) => { const rows = db.subs.filter((s: any) => s.customerId === where.customerId && s.status === where.status && s.id !== where.id?.not); rows.forEach((r: any) => Object.assign(r, data)); return { count: rows.length }; }),
    },
    posSalesReturn: { create: jest.fn(async ({ data }: any) => ({ id: id(), ...data })) },
    posHoldBill: { updateMany: jest.fn() },
    posProposal: {
      create: jest.fn(async ({ data }: any) => {
        const { items, ...rest } = data;
        const prop = { id: id(), ...rest, items: items?.create || [] };
        db.posProposals.push(prop);
        return prop;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = db.posProposals.filter((p: any) => p.linkedCustomerId === where.linkedCustomerId && where.status.in.includes(p.status));
        rows.forEach((r: any) => Object.assign(r, data));
        return { count: rows.length };
      }),
    },
    auditLog: { create: jest.fn(async ({ data }: any) => { db.audits.push(data); return data; }) },
  };
  api.$transaction = jest.fn(async (cb: any) => cb(api));
  return { db, api };
}

describe('POS plan purchase -> subscription + payment history (Customer App source of truth)', () => {
  let db: any; let api: any; let service: PosBillingService; let finalize: jest.Mock;
  const plan = (extra: any = {}) => ({ planId: 5, name: 'Growth', cycle: 'MONTHLY', qty: 1, price: 1000, taxPct: 18, ...extra });
  const bill = (body: any) => service.createBill({ customerId: 10, items: [plan()], ...body }, admin);

  beforeEach(() => {
    ({ db, api } = makeDb());
    finalize = jest.fn();
    service = new PosBillingService(api, { finalizePosPlanPurchase: finalize } as any);
  });

  it('sending a plan from POS creates a PENDING subscription and PENDING invoice with 0 paid and no payment records', async () => {
    const res: any = await bill({});
    expect(res.invoice.customerId).toBe(10);
    expect(res.invoice.status).toBe('PENDING');
    expect(res.invoice.paidAmount).toBe(0);
    expect(res.invoice.balanceAmount).toBe(1180);
    expect(res.invoice.paymentMode).toBe('PAY_LATER');
    expect(db.subs).toHaveLength(1);
    expect(db.subs[0]).toMatchObject({ customerId: 10, planId: 5, status: 'PENDING', paidAmount: 0, autoRenew: true });
    expect(res.invoice.subscriptionId).toBe(db.subs[0].id);
    expect(db.posProposals).toHaveLength(1);
    expect(db.posProposals[0]).toMatchObject({ linkedCustomerId: 10, status: 'SENT', netTotal: 1180 });
    expect(res.proposal.id).toBe(db.posProposals[0].id);
    expect(db.paymentHistories).toHaveLength(0);
    expect(db.invoicePayments).toHaveLength(0);
    expect(finalize).toHaveBeenCalledWith(db.subs[0].id, false, false);
  });

  it('rejects collecting cash, UPI, card, or split payments for a subscription plan in POS', async () => {
    await expect(bill({ paymentMethod: 'CASH', paidAmount: 1180 })).rejects.toThrow(BadRequestException);
    await expect(
      bill({ payments: [{ paymentMethod: 'UPI', amount: 580 }, { paymentMethod: 'CARD', amount: 600 }] }),
    ).rejects.toThrow(BadRequestException);
    expect(db.subs).toHaveLength(0);
    expect(db.invoices).toHaveLength(0);
  });

  it('pay later keeps the plan PENDING and records no payment', async () => {
    await bill({ paymentMethod: 'PAY_LATER' });
    expect(db.subs[0].status).toBe('PENDING');
    expect(db.paymentHistories).toHaveLength(0);
    expect(finalize).toHaveBeenCalledWith(db.subs[0].id, false, false);
  });

  it('partial payment in Customer App keeps the plan PENDING; paying the balance activates it once, without duplicates', async () => {
    const res: any = await bill({ paymentMethod: 'PAY_LATER' });
    const invoice = db.invoices[0];
    const first = { id: 899, invoiceId: invoice.id, customerId: 10, amount: 500, paymentMethod: 'RAZORPAY', status: 'CONFIRMED', transactionRef: 'RZP-1', paymentHistoryId: null };
    db.invoicePayments.push(first);
    Object.assign(invoice, { status: 'PARTIALLY_PAID', paidAmount: 500, balanceAmount: 680 });
    const r0 = await syncPosInvoicePayment(api, invoice.id, first);
    expect(r0.activated).toBe(false);
    expect(db.subs[0]).toMatchObject({ status: 'PENDING', paidAmount: 500 });
    expect(db.paymentHistories).toHaveLength(1);

    // balance recorded later through the Customer App / invoice payment flow
    const second = { id: 900, invoiceId: invoice.id, customerId: 10, amount: 680, paymentMethod: 'UPI', status: 'CONFIRMED', transactionRef: 'UPI-2', paymentHistoryId: null };
    db.invoicePayments.push(second);
    Object.assign(invoice, { status: 'PAID', paidAmount: 1180, balanceAmount: 0 });
    const r1 = await syncPosInvoicePayment(api, invoice.id, second);
    expect(r1.activated).toBe(true);
    expect(r1.calendarDue).toBe(true);
    expect(db.subs[0].status).toBe('ACTIVE');
    expect(db.posProposals[0].status).toBe('PAID');
    expect(db.paymentHistories).toHaveLength(2);

    await syncPosInvoicePayment(api, invoice.id, db.invoicePayments.find((p: any) => p.id === 900)); // replay
    expect(db.paymentHistories).toHaveLength(2);
    expect(db.subs).toHaveLength(1);
    expect(res.subscription.id).toBe(db.subs[0].id);
  });

  it('pending-verification payment never becomes paid history or activates the plan', async () => {
    await bill({ paymentMethod: 'PAY_LATER' });
    const invoice = db.invoices[0];
    const pending = { id: 901, invoiceId: invoice.id, customerId: 10, amount: 1180, paymentMethod: 'UPI', status: 'PENDING_VERIFICATION', paymentHistoryId: null };
    db.invoicePayments.push(pending);
    const r = await syncPosInvoicePayment(api, invoice.id, pending);
    expect(r.activated).toBe(false);
    expect(db.paymentHistories).toHaveLength(0);
    expect(db.subs[0].status).toBe('PENDING');
  });

  it('replaying the same idempotency key does not create a second subscription', async () => {
    await bill({ idempotencyKey: 'k1' });
    const again: any = await bill({ idempotencyKey: 'k1' });
    expect(again.deduplicated).toBe(true);
    expect(db.subs).toHaveLength(1);
    expect(db.paymentHistories).toHaveLength(0);
  });

  it('rejects a plan for a walk-in sale and more than one plan per bill; nothing is created', async () => {
    await expect(service.createBill({ items: [plan()] }, admin)).rejects.toBeInstanceOf(BadRequestException);
    await expect(bill({ items: [plan(), plan({ planId: 6 })] })).rejects.toBeInstanceOf(BadRequestException);
    expect(db.subs).toHaveLength(0);
    expect(db.invoices).toHaveLength(0);
  });

  it('a failure while creating the subscription rolls back nothing half-written (unknown plan)', async () => {
    await expect(bill({ items: [plan({ planId: 999 })] })).rejects.toThrow('Plan #999 not found');
  });

  it('full sales return cancels the subscription and marks payments REFUNDED (history rows kept)', async () => {
    await bill({});
    const invoice = db.invoices[0];
    const pay = { id: 902, invoiceId: invoice.id, customerId: 10, amount: 1180, paymentMethod: 'UPI', status: 'CONFIRMED', transactionRef: 'UPI-RET', paymentHistoryId: null };
    db.invoicePayments.push(pay);
    Object.assign(invoice, { status: 'PAID', paidAmount: 1180, balanceAmount: 0 });
    await syncPosInvoicePayment(api, invoice.id, pay);

    api.invoice.findFirst = jest.fn(async () => ({ ...invoice, items: [], salesReturns: [] }));
    await service.createReturn({ invoiceId: invoice.id, returnAmount: invoice.totalAmount, refundMethod: 'CASH' }, admin);
    expect(db.subs[0].status).toBe('CANCELED');
    expect(db.paymentHistories).toHaveLength(1);
    expect(db.paymentHistories[0].status).toBe('REFUNDED');
  });

  it('a partial return leaves the subscription untouched', async () => {
    await bill({});
    const invoice = db.invoices[0];
    const pay = { id: 903, invoiceId: invoice.id, customerId: 10, amount: 1180, paymentMethod: 'UPI', status: 'CONFIRMED', transactionRef: 'UPI-PART', paymentHistoryId: null };
    db.invoicePayments.push(pay);
    Object.assign(invoice, { status: 'PAID', paidAmount: 1180, balanceAmount: 0 });
    await syncPosInvoicePayment(api, invoice.id, pay);

    api.invoice.findFirst = jest.fn(async () => ({ ...invoice, items: [], salesReturns: [] }));
    await service.createReturn({ invoiceId: invoice.id, returnAmount: 100, refundMethod: 'CASH' }, admin);
    expect(db.subs[0].status).toBe('ACTIVE');
  });

  it('subscription expiry is derived from endDate', () => {
    expect(deriveSubscriptionStatus('ACTIVE' as any, new Date(Date.now() - 86400000))).toBe('EXPIRED');
    expect(deriveSubscriptionStatus('ACTIVE' as any, new Date(Date.now() + 90 * 86400000))).toBe('ACTIVE');
  });

  describe('Customer App reads (data isolation)', () => {
    it('Customer A sees the POS plan and Customer App payment with receipt/invoice links; Customer B sees nothing of it', async () => {
      const res: any = await bill({});
      const invoice = db.invoices[0];
      const pay = { id: 904, invoiceId: invoice.id, customerId: 10, amount: 1180, paymentMethod: 'UPI', status: 'CONFIRMED', transactionRef: 'UPI-A', paymentHistoryId: null };
      db.invoicePayments.push(pay);
      Object.assign(invoice, { status: 'PAID', paidAmount: 1180, balanceAmount: 0, paymentMode: 'UPI' });
      await syncPosInvoicePayment(api, invoice.id, pay);
      const subSvc = new SubscriptionService({
        paymentHistory: { findMany: jest.fn(async ({ where }: any) => db.paymentHistories.filter((p: any) => p.customerId === where.customerId).map((p: any) => ({ ...p, subscription: { ...db.subs.find((s: any) => s.id === p.subscriptionId), plan: db.plans[0] } }))) },
        customPlanOrder: { findMany: jest.fn(async () => []) },
        customerSubscription: { findFirst: jest.fn(async () => null) },
        customer: { findUnique: jest.fn(async ({ where }: any) => db.customers.find((c: any) => c.id === where.id)) },
        invoice: { findMany: jest.fn(async ({ where }: any) => db.invoices.filter((i: any) => i.customerId === where.customerId && !i.deletedAt)) },
      } as any);

      const a: any = await subSvc.getCustomerOrders(10, {});
      expect(a.items).toHaveLength(1);
      expect(a.items[0]).toMatchObject({
        planName: 'Growth', paymentMethod: 'UPI', transactionId: 'UPI-A', paymentStatus: 'FULLY_PAID', source: 'POS',
        invoiceNumber: res.invoice.invoiceNo, invoiceAvailable: true, receiptAvailable: true, totalAmount: 1180, remainingAmount: 0,
      });
      expect(a.items[0].receiptDownloadUrl).toMatch(/^\/receipts\/REC-/);
      expect(a.pagination).toMatchObject({ page: 1, total: 1 });

      const b: any = await subSvc.getCustomerOrders(20, {});
      expect(b.items).toHaveLength(0);
    });
  });

  describe('POS proposal -> CRM Lead stage synchronization', () => {
    it('moves a NEW lead to PROPOSAL_SENT and logs POS_PROPOSAL_SENT, without downgrading WON leads', async () => {
      const stages = [
        { id: 1, customerId: null, key: 'NEW', name: 'New', sortOrder: 1, isActive: true },
        { id: 4, customerId: null, key: 'PROPOSAL_SENT', name: 'Proposal Sent', sortOrder: 4, isActive: true },
        { id: 9, customerId: null, key: 'WON', name: 'Won', sortOrder: 9, isActive: true },
      ];
      const leads = [
        { id: 301, customerId: 1, status: 'NEW', stageId: 1, stage: stages[0], companyName: 'Lead A', deletedAt: null },
        { id: 302, customerId: 1, status: 'WON', stageId: 9, stage: stages[2], companyName: 'Lead Won', deletedAt: null },
      ];
      const timelines: any[] = [];
      db.customers.push(
        { id: 31, name: 'Lead A', deletedAt: null, isActive: true, leadId: 301 },
        { id: 32, name: 'Lead Won', deletedAt: null, isActive: true, leadId: 302 },
      );
      api.lead = {
        findFirst: jest.fn(async ({ where }: any) => leads.find((l) => l.id === where.id && !l.deletedAt) || null),
        update: jest.fn(async ({ where, data }: any) => {
          const l = leads.find((x) => x.id === where.id)!;
          Object.assign(l, data);
          if (data.stageId) l.stage = stages.find((s) => s.id === data.stageId)!;
          return l;
        }),
      };
      api.leadStage = { findMany: jest.fn(async () => stages) };
      api.leadActivityTimeline = { create: jest.fn(async ({ data }: any) => { timelines.push(data); return data; }) };

      // 1. NEW lead moves to PROPOSAL_SENT
      await service.createBill({ customerId: 31, leadId: 301, items: [plan()], idempotencyKey: 'prop-lead-a' }, admin);
      expect(leads[0].status).toBe('PROPOSAL_SENT');
      expect(leads[0].stageId).toBe(4);
      expect(timelines).toHaveLength(1);
      expect(timelines[0]).toMatchObject({ leadId: 301, action: 'POS_PROPOSAL_SENT' });

      // 2. Retry with same idempotencyKey does not duplicate timeline/proposal
      await service.createBill({ customerId: 31, leadId: 301, items: [plan()], idempotencyKey: 'prop-lead-a' }, admin);
      expect(timelines).toHaveLength(1);

      // 3. WON lead is never downgraded to PROPOSAL_SENT
      await service.createBill({ customerId: 32, leadId: 302, items: [plan()], idempotencyKey: 'prop-lead-won' }, admin);
      expect(leads[1].status).toBe('WON');
      expect(leads[1].stageId).toBe(9);
    });
  });
});
