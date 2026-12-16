import { BadRequestException } from '@nestjs/common';
import { InvoiceStatus } from '@prisma/client';
import { PosBillingService } from './pos-billing.service';

describe('PosBillingService', () => {
  const superUser = { id: 1, role: 'SUPER_ADMIN', firstName: 'Super', lastName: 'Admin' };

  function makeMockPrisma() {
    const tx = {
      customer: {
        findFirst: jest.fn(),
        create: jest.fn(),
      },
      lead: { findFirst: jest.fn() },
      contact: {
        findFirst: jest.fn(),
        create: jest.fn(),
      },
      product: {
        findFirst: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      invoice: {
        create: jest.fn(),
        update: jest.fn(),
      },
      invoicePayment: {
        create: jest.fn(),
      },
      posHoldBill: {
        updateMany: jest.fn(),
      },
      posSalesReturn: {
        create: jest.fn(),
      },
      auditLog: {
        create: jest.fn(),
      },
    };

    const prisma: any = {
      invoice: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        findMany: jest.fn(),
        count: jest.fn(),
        aggregate: jest.fn(),
      },
      posHoldBill: {
        create: jest.fn(),
        findUnique: jest.fn(),
        findMany: jest.fn(),
        update: jest.fn(),
      },
      posSalesReturn: {
        findMany: jest.fn(),
        aggregate: jest.fn(),
      },
      invoicePayment: {
        findMany: jest.fn(),
        count: jest.fn(),
        aggregate: jest.fn(),
      },
      product: { findMany: jest.fn() },
      plan: { findMany: jest.fn() },
      customer: { findMany: jest.fn() },
      $transaction: jest.fn(async (cb) => cb(tx)),
    };

    return { prisma, tx };
  }

  it('deduplicates POS bill when idempotencyKey already exists', async () => {
    const { prisma } = makeMockPrisma();
    prisma.invoice.findUnique.mockResolvedValue({ id: 99, invoiceNo: 'POS-2026-000099' });
    const svc = new PosBillingService(prisma);

    const res = await svc.createBill(
      {
        idempotencyKey: 'dup-key-1',
        items: [{ name: 'Starter Plan', qty: 1, price: 1000 }],
      },
      superUser,
    );

    expect(res.deduplicated).toBe(true);
    expect(res.invoice.id).toBe(99);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('creates a PAID walk-in POS invoice with multiple/split payments and decrements stock', async () => {
    const { prisma, tx } = makeMockPrisma();
    prisma.invoice.findUnique.mockResolvedValue(null);
    tx.customer.findFirst.mockResolvedValue({ id: 5, name: 'Walk-In Customer' });
    tx.contact.findFirst.mockResolvedValue({ id: 12, customerId: 5 });
    tx.product.findFirst.mockResolvedValue({ id: 7, name: 'POS Thermal Printer', sku: 'PRN-01', stock: 10, unitPrice: 2000 });
    tx.invoice.create.mockImplementation(async ({ data }) => ({ id: 101, ...data }));
    tx.invoicePayment.create.mockImplementation(async ({ data }) => ({ id: 201, ...data }));

    const svc = new PosBillingService(prisma);
    const res = await svc.createBill(
      {
        idempotencyKey: 'key-multi-1',
        walkInName: 'Rohan',
        walkInPhone: '9876543210',
        items: [{ productId: 7, name: 'POS Thermal Printer', qty: 2, price: 2000, taxPct: 0 }],
        payments: [
          { paymentMethod: 'CASH', amount: 1500 },
          { paymentMethod: 'UPI', amount: 2500, transactionRef: 'UTR123' },
        ],
      },
      superUser,
    );

    expect(res.deduplicated).toBe(false);
    expect(res.invoice.status).toBe(InvoiceStatus.PAID);
    expect(res.invoice.paymentMode).toBe('MULTIPLE');
    expect(res.invoice.paidAmount).toBe(4000);
    expect(res.invoice.balanceAmount).toBe(0);
    expect(res.invoice.isWalkIn).toBe(true);
    expect(tx.product.update).toHaveBeenCalledWith({
      where: { id: 7 },
      data: { stock: { decrement: 2 } },
    });
    expect(tx.invoicePayment.create).toHaveBeenCalledTimes(2);
  });

  it('creates a PARTIALLY_PAID invoice for partial payment and retains due balance', async () => {
    const { prisma, tx } = makeMockPrisma();
    prisma.invoice.findUnique.mockResolvedValue(null);
    tx.customer.findFirst.mockResolvedValue({ id: 8, name: 'Acme Corp' });
    tx.contact.findFirst.mockResolvedValue({ id: 22, customerId: 8 });
    tx.invoice.create.mockImplementation(async ({ data }) => ({ id: 102, ...data }));
    tx.invoicePayment.create.mockImplementation(async ({ data }) => ({ id: 202, ...data }));

    const svc = new PosBillingService(prisma);
    const res = await svc.createBill(
      {
        customerId: 8,
        paymentMethod: 'CARD',
        paidAmount: 400,
        items: [{ name: 'Growth Plan', qty: 1, price: 1000 }],
      },
      superUser,
    );

    expect(res.invoice.status).toBe(InvoiceStatus.PARTIALLY_PAID);
    expect(res.invoice.totalAmount).toBe(1000);
    expect(res.invoice.paidAmount).toBe(400);
    expect(res.invoice.balanceAmount).toBe(600);
  });

  it('rejects bill when product stock is insufficient', async () => {
    const { prisma, tx } = makeMockPrisma();
    prisma.invoice.findUnique.mockResolvedValue(null);
    tx.customer.findFirst.mockResolvedValue({ id: 5, name: 'Walk-In Customer' });
    tx.contact.findFirst.mockResolvedValue({ id: 12, customerId: 5 });
    tx.product.findFirst.mockResolvedValue({ id: 7, name: 'Scanner', sku: 'SCN-1', stock: 1, unitPrice: 500 });

    const svc = new PosBillingService(prisma);
    await expect(
      svc.createBill(
        { items: [{ productId: 7, name: 'Scanner', qty: 3, price: 500 }] },
        superUser,
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('creates and resumes a hold bill without creating an invoice', async () => {
    const { prisma } = makeMockPrisma();
    prisma.posHoldBill.create.mockResolvedValue({ id: 55, holdNo: 'HOLD-2026-000055', status: 'HELD' });
    prisma.posHoldBill.findUnique.mockResolvedValue({ id: 55, holdNo: 'HOLD-2026-000055', status: 'HELD' });
    prisma.posHoldBill.update.mockResolvedValue({ id: 55, holdNo: 'HOLD-2026-000055', status: 'RESUMED' });

    const svc = new PosBillingService(prisma);
    const held = await svc.createHoldBill({ items: [{ name: 'Item A', qty: 1, price: 100 }], estimatedTotal: 100 }, superUser);
    expect(held.status).toBe('HELD');

    const resumed = await svc.resumeHoldBill(55, superUser);
    expect(resumed.status).toBe('RESUMED');
    expect(prisma.invoice.findUnique).not.toHaveBeenCalled();
  });

  it('creates a sales return, restores stock, and updates invoice orderStatus', async () => {
    const { prisma, tx } = makeMockPrisma();
    prisma.invoice.findFirst.mockResolvedValue({
      id: 101,
      invoiceNo: 'POS-2026-101',
      customerId: 8,
      totalAmount: 2000,
      items: [],
      salesReturns: [],
    });
    tx.posSalesReturn.create.mockImplementation(async ({ data }) => ({ id: 301, ...data }));

    const svc = new PosBillingService(prisma);
    const ret = await svc.createReturn(
      {
        invoiceId: 101,
        returnAmount: 2000,
        refundMethod: 'UPI',
        reason: 'Defective',
        items: [{ productId: 7, quantity: 1 }],
      },
      superUser,
    );

    expect(ret.returnAmount).toBe(2000);
    expect(tx.product.updateMany).toHaveBeenCalledWith({
      where: { id: 7 },
      data: { stock: { increment: 1 } },
    });
    expect(tx.invoice.update).toHaveBeenCalledWith({
      where: { id: 101 },
      data: { orderStatus: 'RETURNED' },
    });
  });

  it('validates FULL_PAID, PARTIALLY_PAID, overpayment, negative, and PAY_LATER rules server-side', async () => {
    const { prisma, tx } = makeMockPrisma();
    prisma.invoice.findUnique.mockResolvedValue(null);
    tx.customer.findFirst.mockResolvedValue({ id: 5, name: 'Walk-In Customer' });
    tx.contact.findFirst.mockResolvedValue({ id: 12, customerId: 5 });
    tx.invoice.create.mockImplementation(async ({ data }) => ({ id: 105, ...data }));
    tx.invoicePayment.create.mockImplementation(async ({ data }) => ({ id: 205, ...data }));

    const svc = new PosBillingService(prisma);

    // Reject negative amount
    await expect(
      svc.createBill(
        { paymentMethod: 'CASH', paidAmount: -50, items: [{ name: 'Item', qty: 1, price: 500 }] },
        superUser,
      ),
    ).rejects.toThrow(BadRequestException);

    // Reject overpayment
    await expect(
      svc.createBill(
        { paymentMethod: 'UPI', paidAmount: 600, items: [{ name: 'Item', qty: 1, price: 500 }] },
        superUser,
      ),
    ).rejects.toThrow(BadRequestException);

    // Reject PARTIALLY_PAID with full amount
    await expect(
      svc.createBill(
        {
          paymentMethod: 'UPI',
          paymentStatusIntent: 'PARTIALLY_PAID',
          paidAmount: 500,
          items: [{ name: 'Item', qty: 1, price: 500 }],
        },
        superUser,
      ),
    ).rejects.toThrow(BadRequestException);

    // Reject FULL_PAID with partial amount
    await expect(
      svc.createBill(
        {
          paymentMethod: 'CASH',
          paymentStatusIntent: 'FULL_PAID',
          paidAmount: 200,
          items: [{ name: 'Item', qty: 1, price: 500 }],
        },
        superUser,
      ),
    ).rejects.toThrow(BadRequestException);

    // PAY_LATER creates PENDING invoice with 0 paid and no payment rows
    const payLaterRes = await svc.createBill(
      { paymentMethod: 'PAY_LATER', items: [{ name: 'Item', qty: 1, price: 500 }] },
      superUser,
    );
    expect(payLaterRes.invoice.status).toBe(InvoiceStatus.PENDING);
    expect(payLaterRes.invoice.paidAmount).toBe(0);
    expect(payLaterRes.invoice.balanceAmount).toBe(500);
    expect(tx.invoicePayment.create).not.toHaveBeenCalled();
  });

  it.each(['CASH', 'UPI', 'CARD', 'BANK_TRANSFER'])(
    'supports arbitrary partial payment (₹5000 of ₹9999) via %s independently of Cash',
    async (method) => {
      const { prisma, tx } = makeMockPrisma();
      prisma.invoice.findUnique.mockResolvedValue(null);
      tx.customer.findFirst.mockResolvedValue({ id: 5, name: 'Walk-In Customer' });
      tx.contact.findFirst.mockResolvedValue({ id: 12, customerId: 5 });
      tx.invoice.create.mockImplementation(async ({ data }) => ({ id: 106, ...data }));
      tx.invoicePayment.create.mockImplementation(async ({ data }) => ({ id: 206, ...data }));

      const svc = new PosBillingService(prisma);
      const res = await svc.createBill(
        {
          paymentMethod: method,
          paymentStatusIntent: 'PARTIALLY_PAID',
          paidAmount: 5000,
          transactionRef: `${method}-REF-1`,
          items: [{ name: 'Pro Plan', qty: 1, price: 9999 }],
        },
        superUser,
      );

      expect(res.invoice.status).toBe(InvoiceStatus.PARTIALLY_PAID);
      expect(res.invoice.totalAmount).toBe(9999);
      expect(res.invoice.paidAmount).toBe(5000);
      expect(res.invoice.balanceAmount).toBe(4999);
      expect(res.invoice.paymentMode).toBe(method);
      expect(tx.invoicePayment.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            paymentMethod: method,
            amount: 5000,
            transactionRef: `${method}-REF-1`,
          }),
        }),
      );
    },
  );

  it('supports partial payment with MULTIPLE split components (e.g. ₹2000 CASH + ₹3000 UPI of ₹9999)', async () => {
    const { prisma, tx } = makeMockPrisma();
    prisma.invoice.findUnique.mockResolvedValue(null);
    tx.customer.findFirst.mockResolvedValue({ id: 5, name: 'Walk-In Customer' });
    tx.contact.findFirst.mockResolvedValue({ id: 12, customerId: 5 });
    tx.invoice.create.mockImplementation(async ({ data }) => ({ id: 107, ...data }));
    tx.invoicePayment.create.mockImplementation(async ({ data }) => ({ id: 207, ...data }));

    const svc = new PosBillingService(prisma);
    const res = await svc.createBill(
      {
        paymentStatusIntent: 'PARTIALLY_PAID',
        payments: [
          { paymentMethod: 'CASH', amount: 2000 },
          { paymentMethod: 'UPI', amount: 3000, transactionRef: 'UTR-999' },
        ],
        items: [{ name: 'Pro Plan', qty: 1, price: 9999 }],
      },
      superUser,
    );

    expect(res.invoice.status).toBe(InvoiceStatus.PARTIALLY_PAID);
    expect(res.invoice.paymentMode).toBe('MULTIPLE');
    expect(res.invoice.paidAmount).toBe(5000);
    expect(res.invoice.balanceAmount).toBe(4999);
    expect(tx.invoicePayment.create).toHaveBeenCalledTimes(2);
  });
});
