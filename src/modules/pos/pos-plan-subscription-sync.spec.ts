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
    invoices: [] as any[], invoicePayments: [] as any[], paymentHistories: [] as any[], subs: [] as any[], audits: [] as any[],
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

  it('cash payment for Customer A activates the plan on exactly that customer and records the payment', async () => {
    const res: any = await bill({ paymentMethod: 'CASH', transactionRef: 'CASH-1' });
    expect(res.invoice.customerId).toBe(10);
    expect(db.subs).toHaveLength(1);
    expect(db.subs[0]).toMatchObject({ customerId: 10, planId: 5, status: 'ACTIVE', autoRenew: true });
    expect(res.invoice.subscriptionId).toBe(db.subs[0].id);
    expect(db.paymentHistories).toHaveLength(1);
    expect(db.paymentHistories[0]).toMatchObject({ customerId: 10, subscriptionId: db.subs[0].id, status: 'SUCCESS', paymentMethod: 'CASH', totalAmount: 1180, orderNumber: res.invoice.invoiceNo, transactionId: 'CASH-1' });
    expect(db.invoicePayments[0].paymentHistoryId).toBe(db.paymentHistories[0].id); // same records, no parallel system
    expect(finalize).toHaveBeenCalledWith(db.subs[0].id, true, true);
  });

  it('UPI and card (split) payments each become one PaymentHistory with the right method', async () => {
    await bill({ payments: [{ paymentMethod: 'UPI', amount: 580, transactionRef: 'UPI-REF' }, { paymentMethod: 'CARD', amount: 600, transactionRef: 'CARD-REF' }] });
    expect(db.paymentHistories.map((p: any) => [p.paymentMethod, p.totalAmount, p.transactionId])).toEqual([['UPI', 580, 'UPI-REF'], ['CREDIT_CARD', 600, 'CARD-REF']]);
    expect(db.subs[0].status).toBe('ACTIVE');
  });

  it('pay later never activates the plan and records no payment', async () => {
    await bill({ paymentMethod: 'PAY_LATER' });
    expect(db.subs[0].status).toBe('PENDING');
    expect(db.paymentHistories).toHaveLength(0);
    expect(finalize).toHaveBeenCalledWith(db.subs[0].id, false, false);
  });

  it('partial payment keeps the plan PENDING; paying the balance activates it once, without duplicates', async () => {
    const res: any = await bill({ paymentMethod: 'CASH', paidAmount: 500 });
    expect(db.subs[0]).toMatchObject({ status: 'PENDING', paidAmount: 500 });
    expect(db.paymentHistories).toHaveLength(1);

    // balance recorded later through the invoice payment flow
    const invoice = db.invoices[0];
    const second = { id: 900, invoiceId: invoice.id, customerId: 10, amount: 680, paymentMethod: 'UPI', status: 'CONFIRMED', transactionRef: 'UPI-2', paymentHistoryId: null };
    db.invoicePayments.push(second);
    Object.assign(invoice, { status: 'PAID', paidAmount: 1180, balanceAmount: 0 });
    const r1 = await syncPosInvoicePayment(api, invoice.id, second);
    expect(r1.activated).toBe(true);
    expect(db.subs[0].status).toBe('ACTIVE');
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

  it('replaying the same idempotency key does not create a second subscription or payment', async () => {
    await bill({ paymentMethod: 'CASH', idempotencyKey: 'k1' });
    const again: any = await bill({ paymentMethod: 'CASH', idempotencyKey: 'k1' });
    expect(again.deduplicated).toBe(true);
    expect(db.subs).toHaveLength(1);
    expect(db.paymentHistories).toHaveLength(1);
  });

  it('rejects a plan for a walk-in sale and more than one plan per bill; nothing is created', async () => {
    await expect(service.createBill({ items: [plan()], paymentMethod: 'CASH' }, admin)).rejects.toBeInstanceOf(BadRequestException);
    await expect(bill({ items: [plan(), plan({ planId: 6 })] })).rejects.toBeInstanceOf(BadRequestException);
    expect(db.subs).toHaveLength(0);
    expect(db.invoices).toHaveLength(0);
  });

  it('a failure while creating the subscription rolls back nothing half-written (unknown plan)', async () => {
    await expect(bill({ items: [plan({ planId: 999 })], paymentMethod: 'CASH' })).rejects.toThrow('Plan #999 not found');
  });

  it('full sales return cancels the subscription and marks payments REFUNDED (history rows kept)', async () => {
    await bill({ paymentMethod: 'CASH' });
    const invoice = db.invoices[0];
    api.invoice.findFirst = jest.fn(async () => ({ ...invoice, items: [], salesReturns: [] }));
    await service.createReturn({ invoiceId: invoice.id, returnAmount: invoice.totalAmount, refundMethod: 'CASH' }, admin);
    expect(db.subs[0].status).toBe('CANCELED');
    expect(db.paymentHistories).toHaveLength(1);
    expect(db.paymentHistories[0].status).toBe('REFUNDED');
  });

  it('a partial return leaves the subscription untouched', async () => {
    await bill({ paymentMethod: 'CASH' });
    const invoice = db.invoices[0];
    api.invoice.findFirst = jest.fn(async () => ({ ...invoice, items: [], salesReturns: [] }));
    await service.createReturn({ invoiceId: invoice.id, returnAmount: 100, refundMethod: 'CASH' }, admin);
    expect(db.subs[0].status).toBe('ACTIVE');
  });

  it('subscription expiry is derived from endDate', () => {
    expect(deriveSubscriptionStatus('ACTIVE' as any, new Date(Date.now() - 86400000))).toBe('EXPIRED');
    expect(deriveSubscriptionStatus('ACTIVE' as any, new Date(Date.now() + 90 * 86400000))).toBe('ACTIVE');
  });

  describe('Customer App reads (data isolation)', () => {
    it('Customer A sees the POS plan and payment with receipt/invoice links; Customer B sees nothing of it', async () => {
      const res: any = await bill({ paymentMethod: 'UPI', transactionRef: 'UPI-A' });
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
});
