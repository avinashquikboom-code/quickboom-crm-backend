/**
 * DB-backed verification that Admin Panel deletions are enforced on the backend and are what the
 * Customer App reads (real Prisma, real transactions, real services). Runs only against a LOCAL
 * Postgres; skipped otherwise so it can never touch a shared DB.
 */
import { NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { SubscriptionService } from './subscription.service';
import { InvoiceService } from '../invoice/invoice.service';
import { CustomerService } from '../customer/customer.service';
import { PaymentService } from '../payment/payment.service';

const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL || '');
const d = isLocal ? describe : describe.skip;

d('Admin deletion ⇄ Customer App synchronisation (local DB)', () => {
  const prisma = new PrismaService();
  const tag = `dsync${Date.now()}`;
  const admin: any = { id: 0, name: 'Super Admin', role: 'SUPER_ADMIN', email: `${tag}-admin@t.test` };

  const subSvc = new SubscriptionService(
    prisma as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
  );
  const invSvc = new InvoiceService(prisma as any);
  const custSvc = new CustomerService(prisma as any, {} as any, {} as any);
  const paySvc: PaymentService = Object.create(PaymentService.prototype);
  (paySvc as any).prisma = prisma;

  let planId: number;
  let A: number; // customer under test
  let B: number; // unrelated customer
  let contactA: number;
  let contactB: number;
  const customerIds: number[] = [];

  const mkSub = (customerId: number, extra: any = {}) =>
    prisma.customerSubscription.create({
      data: {
        customerId,
        planId,
        status: 'ACTIVE',
        startDate: new Date('2026-12-01'),
        endDate: new Date('2027-12-01'),
        paidAmount: 5899,
        ...extra,
      },
    });

  const mkPurchase = async (opts: {
    customerId: number;
    contactId: number;
    subscriptionId: number | null;
    invoiceNo: string;
    orderNumber: string;
    source: string;
    linkPayment?: boolean;
    notes?: string;
  }) => {
    const ph = await prisma.paymentHistory.create({
      data: {
        customerId: opts.customerId,
        subscriptionId: opts.subscriptionId,
        amount: 5000,
        taxAmount: 899,
        totalAmount: 5899,
        status: 'SUCCESS',
        orderNumber: opts.orderNumber,
        planId,
        planName: `${tag}-plan`,
      },
    });
    const inv = await prisma.invoice.create({
      data: {
        customerId: opts.customerId,
        contactId: opts.contactId,
        subscriptionId: opts.subscriptionId,
        invoiceNo: opts.invoiceNo,
        status: 'PAID',
        issueDate: new Date('2026-12-01'),
        dueDate: new Date('2026-12-01'),
        subTotal: 5000,
        taxAmount: 899,
        totalAmount: 5899,
        paidAmount: 5899,
        balanceAmount: 0,
        source: opts.source,
        planName: `${tag}-plan`,
        notes: opts.notes ?? `Subscription payment. Order: ${opts.orderNumber}`,
      },
    });
    if (opts.linkPayment !== false) await prisma.invoicePayment.create({
      data: {
        invoiceId: inv.id,
        customerId: opts.customerId,
        paymentHistoryId: ph.id,
        amount: 5899,
        paymentMode: 'ONLINE',
        paymentMethod: 'RAZORPAY',
        idempotencyKey: `${tag}-${opts.invoiceNo}`,
      },
    });
    return { ph, inv };
  };

  const mkCalendar = async (customerId: number, subscriptionId: number) => {
    const startedWork = await prisma.work.create({
      data: { customerId, subscriptionId, title: `${tag}-done`, status: 'COMPLETED' },
    });
    const pendingWork = await prisma.work.create({
      data: { customerId, subscriptionId, title: `${tag}-pending`, status: 'SCHEDULED' },
    });
    const pendingSch = await prisma.monthlySchedule.create({
      data: { customerId, subscriptionId, month: 12, year: 2026, startDate: new Date('2026-12-01'), endDate: new Date('2026-12-31'), status: 'PLANNED' },
    });
    await prisma.subscriptionInstallment.create({
      data: {
        customerId, subscriptionId, amount: 100, totalAmount: 118,
        dueDate: new Date('2027-01-01'), expiryDate: new Date('2027-01-10'), bufferEndDate: new Date('2027-01-15'),
      },
    });
    return { startedWork, pendingWork, pendingSch };
  };

  const myPlanIds = async (customerId: number) =>
    ((await custSvc.getCustomerPlans(customerId)) as any).data.plans.map((p: any) => p.subscriptionId);

  beforeAll(async () => {
    const adminRow = await prisma.user.create({
      data: { email: admin.email, passwordHash: 'x', firstName: 'Super', lastName: 'Admin' },
    });
    admin.id = adminRow.id;
    const plan = await prisma.plan.create({
      data: { name: `${tag}-plan`, monthlyPrice: 5000, yearlyPrice: 50000, features: [], code: `${tag}-code` } as any,
    });
    planId = plan.id;
    for (const n of ['A', 'B']) {
      const c = await prisma.customer.create({ data: { name: `${tag}-${n}`, email: `${tag}-${n}@t.test` } });
      customerIds.push(c.id);
      const ct = await prisma.contact.create({
        data: { customerId: c.id, firstName: 'Bill', lastName: n, email: `${tag}-c${n}@t.test`, phone: '9999999999' } as any,
      });
      if (n === 'A') { A = c.id; contactA = ct.id; } else { B = c.id; contactB = ct.id; }
    }
  });

  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { OR: [{ customerId: { in: customerIds } }, { userId: admin.id }] } });
    await prisma.user.deleteMany({ where: { id: admin.id } });
    await prisma.customer.deleteMany({ where: { id: { in: customerIds } } });
    await prisma.plan.deleteMany({ where: { id: planId } });
    await prisma.$disconnect();
  });

  it('1-3. Admin deletes a Customer-App subscription -> gone from My Plans/history, calendar removed, nothing else touched', async () => {
    const subApp = await mkSub(A);
    const subKeep = await mkSub(A, { status: 'EXPIRED' });
    const subB = await mkSub(B);
    const cal = await mkCalendar(A, subApp.id);
    const calB = await mkCalendar(B, subB.id);

    expect(await myPlanIds(A)).toEqual(expect.arrayContaining([subApp.id, subKeep.id]));

    const res: any = await subSvc.deleteCustomerSubscription(subApp.id, admin);
    expect(res).toMatchObject({ success: true, deleted: true, deletedWorkCount: 1, deletedScheduleCount: 1 });

    // Customer App reads (same backend rows; a live session just re-queries)
    const ids = await myPlanIds(A);
    expect(ids).not.toContain(subApp.id);
    expect(ids).toContain(subKeep.id);
    const history: any[] = await custSvc.getCustomerPlanHistory(A);
    expect(history.map((h) => h.id)).not.toContain(subApp.id);

    // calendar: pending work + staff schedule + installments removed; started history kept
    expect(await prisma.work.findUnique({ where: { id: cal.pendingWork.id } })).toBeNull();
    expect(await prisma.monthlySchedule.findUnique({ where: { id: cal.pendingSch.id } })).toBeNull();
    expect(await prisma.subscriptionInstallment.count({ where: { subscriptionId: subApp.id } })).toBe(0);
    expect(await prisma.work.findUnique({ where: { id: cal.startedWork.id } })).not.toBeNull();

    // plan master + unrelated customer untouched
    expect(await prisma.plan.findUnique({ where: { id: planId } })).not.toBeNull();
    expect(await prisma.customerSubscription.findUnique({ where: { id: subB.id } })).not.toBeNull();
    expect(await prisma.work.findUnique({ where: { id: calB.pendingWork.id } })).not.toBeNull();
    expect(await prisma.monthlySchedule.findUnique({ where: { id: calB.pendingSch.id } })).not.toBeNull();

    // audit evidence
    const audit = await prisma.auditLog.findFirst({
      where: { customerId: A, action: 'DELETE_SUBSCRIPTION_PERMANENT', entityId: String(subApp.id) },
    });
    expect(audit).not.toBeNull();
    expect(audit!.userName).toBe('Super Admin');
  });

  it('4-5. Admin (bulk) deletes POS-created subscriptions -> same synchronisation, invoices stay until deleted', async () => {
    const pos1 = await mkSub(A);
    const pos2 = await mkSub(A);
    await mkCalendar(A, pos1.id);
    const p = await mkPurchase({ customerId: A, contactId: contactA, subscriptionId: pos1.id, invoiceNo: `POS-${tag}-1`, orderNumber: `POS-${tag}-1`, source: 'POS' });

    const res: any = await subSvc.bulkDeleteCustomerSubscriptions([pos1.id, pos2.id], admin);
    expect(res).toMatchObject({ success: true, deletedCount: 2 });

    expect(await prisma.customerSubscription.count({ where: { id: { in: [pos1.id, pos2.id] } } })).toBe(0);
    const ids = await myPlanIds(A);
    expect(ids).not.toContain(pos1.id);
    expect(ids).not.toContain(pos2.id);
    expect(await prisma.work.count({ where: { subscriptionId: pos1.id } })).toBe(0);
    // the invoice is a separate record: preserved, FK nulled (no orphan reference)
    const inv = await prisma.invoice.findUnique({ where: { id: p.inv.id } });
    expect(inv).not.toBeNull();
    expect(inv!.subscriptionId).toBeNull();
  });

  it('6-8. Admin deletes an invoice -> gone from Orders/Purchase History + billing + detail/PDF; unrelated purchases intact; not resurrected', async () => {
    const subX = await mkSub(A);
    const subY = await mkSub(A);
    const subB = await mkSub(B);
    const x = await mkPurchase({ customerId: A, contactId: contactA, subscriptionId: subX.id, invoiceNo: 'INV-2026-DS' + tag.slice(-6).toUpperCase(), orderNumber: '#QB-DS' + tag.slice(-6).toUpperCase(), source: 'SUBSCRIPTION' });
    const y = await mkPurchase({ customerId: A, contactId: contactA, subscriptionId: subY.id, invoiceNo: `INV-${tag}-Y`, orderNumber: `INV-${tag}-Y`, source: 'SUBSCRIPTION' });
    const b = await mkPurchase({ customerId: B, contactId: contactB, subscriptionId: subB.id, invoiceNo: `INV-${tag}-B`, orderNumber: `INV-${tag}-B`, source: 'SUBSCRIPTION' });

    const before: any = await invSvc.findAll(A, { limit: 100 } as any, { id: 5, customerId: A, role: 'CUSTOMER' });
    expect(before.data.map((i: any) => i.id)).toEqual(expect.arrayContaining([x.inv.id, y.inv.id]));
    const ordersBefore: any = await paySvc.getPaymentHistory({ customerId: A }, A);
    expect(JSON.stringify(ordersBefore)).toContain('DS' + tag.slice(-6).toUpperCase());

    const res: any = await invSvc.remove(A, x.inv.id, admin);
    expect(res.success).toBe(true);

    // invoice list (runs reconcile, which must NOT bring it back)
    const after: any = await invSvc.findAll(A, { limit: 100 } as any, { id: 5, customerId: A, role: 'CUSTOMER' });
    const afterIds = after.data.map((i: any) => i.id);
    expect(afterIds).not.toContain(x.inv.id);
    expect(afterIds).toContain(y.inv.id);
    expect(await prisma.invoice.count({ where: { customerId: A, invoiceNo: x.inv.invoiceNo } })).toBe(0);

    // detail + PDF + receipts are no longer reachable for the deleted invoice
    await expect(invSvc.findOne(A, x.inv.id, { id: 5, customerId: A, role: 'CUSTOMER' })).rejects.toBeInstanceOf(NotFoundException);
    const pdfRes: any = { headersSent: false, status: jest.fn().mockReturnThis(), json: jest.fn(), setHeader: jest.fn(), end: jest.fn() };
    await invSvc.downloadInvoicePdf(A, x.inv.id, { id: 5, customerId: A, role: 'CUSTOMER' }, pdfRes);
    expect(pdfRes.status).toHaveBeenCalledWith(404);
    expect(pdfRes.end).not.toHaveBeenCalled();
    await expect(invSvc.getInvoicePayments(A, x.inv.id, { id: 5, customerId: A, role: 'CUSTOMER' })).rejects.toBeInstanceOf(NotFoundException);

    // Orders / Purchase History: purchase gone, unrelated purchases still listed
    const orders: any = await paySvc.getPaymentHistory({ customerId: A }, A);
    const ordersJson = JSON.stringify(orders);
    expect(ordersJson).not.toContain('DS' + tag.slice(-6).toUpperCase());
    expect(ordersJson).toContain(`INV-${tag}-Y`);

    // financial record preserved (soft-retired), subscription of the deleted purchase removed
    const retired = await prisma.paymentHistory.findUnique({ where: { id: x.ph.id } });
    expect(retired).not.toBeNull();
    expect(retired!.deletedAt).not.toBeNull();
    expect(await prisma.customerSubscription.findUnique({ where: { id: subX.id } })).toBeNull();

    // unrelated purchases & customer B fully intact
    expect((await prisma.paymentHistory.findUnique({ where: { id: y.ph.id } }))!.deletedAt).toBeNull();
    expect(await prisma.invoice.findUnique({ where: { id: y.inv.id } })).not.toBeNull();
    expect(await prisma.customerSubscription.findUnique({ where: { id: subY.id } })).not.toBeNull();
    expect(await prisma.invoice.findUnique({ where: { id: b.inv.id } })).not.toBeNull();
    expect((await prisma.paymentHistory.findUnique({ where: { id: b.ph.id } }))!.deletedAt).toBeNull();

    const audit = await prisma.auditLog.findFirst({
      where: { customerId: A, action: 'PURCHASE_HARD_DELETED', entityId: String(x.inv.id) },
    });
    expect(audit).not.toBeNull();
  });

  it('6b. Razorpay-style purchase (no subscription / InvoicePayment link; "#QB-…" order <-> "INV-2026-…" invoice) is not resurrected by reconciliation', async () => {
    const code = 'RZ' + tag.slice(-6).toUpperCase();
    const r = await mkPurchase({
      customerId: A, contactId: contactA, subscriptionId: null,
      invoiceNo: `INV-2026-${code}`, orderNumber: `#QB-${code}`, source: 'SUBSCRIPTION',
      linkPayment: false, notes: 'Subscription payment (no order ref)',
    });
    expect(JSON.stringify(await paySvc.getPaymentHistory({ customerId: A }, A))).toContain(code);

    await invSvc.remove(A, r.inv.id, admin);

    const list: any = await invSvc.findAll(A, { limit: 100 } as any, { id: 5, customerId: A, role: 'CUSTOMER' });
    expect(list.data.map((i: any) => i.invoiceNo)).not.toContain(`INV-2026-${code}`);
    expect(await prisma.invoice.count({ where: { customerId: A, invoiceNo: `INV-2026-${code}` } })).toBe(0);
    expect(JSON.stringify(await paySvc.getPaymentHistory({ customerId: A }, A))).not.toContain(code);
    expect((await prisma.paymentHistory.findUnique({ where: { id: r.ph.id } }))!.deletedAt).not.toBeNull();
  });

  it('9. A customer session cannot read another customer’s records or a deleted invoice (per-request DB read)', async () => {
    const subB = await mkSub(B);
    const b = await mkPurchase({ customerId: B, contactId: contactB, subscriptionId: subB.id, invoiceNo: `INV-${tag}-B2`, orderNumber: `INV-${tag}-B2`, source: 'SUBSCRIPTION' });
    await expect(invSvc.findOne(A, b.inv.id, { id: 5, customerId: A, role: 'CUSTOMER' })).rejects.toBeInstanceOf(NotFoundException);
    expect(await myPlanIds(A)).not.toContain(subB.id);

    // admin deletes B's invoice while B's "session" is open -> B's very next request reflects it
    const bUser = { id: 6, customerId: B, role: 'CUSTOMER' };
    expect(((await invSvc.findOne(B, b.inv.id, bUser)) as any).id).toBe(b.inv.id);
    await invSvc.remove(B, b.inv.id, admin);
    await expect(invSvc.findOne(B, b.inv.id, bUser)).rejects.toBeInstanceOf(NotFoundException);
    expect(await myPlanIds(B)).not.toContain(subB.id);
  });
});
