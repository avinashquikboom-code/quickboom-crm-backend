import 'reflect-metadata';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { BadRequestException } from '@nestjs/common';
import { RecordInvoicePaymentDto } from './dto/invoice.dto';
import { InvoiceService } from './invoice.service';

describe('RecordInvoicePaymentDto & InvoiceService.recordPayment', () => {
  it('accepts OFFLINE paymentMode with UPI, CASH, BANK_TRANSFER and rejects UPI as paymentMode', async () => {
    for (const method of ['UPI', 'CASH', 'BANK_TRANSFER']) {
      const dto = plainToInstance(RecordInvoicePaymentDto, {
        amount: 15000,
        paymentMode: 'OFFLINE',
        paymentMethod: method,
        transactionRef: 'REF-123',
      });
      const errors = await validate(dto);
      expect(errors).toHaveLength(0);
    }

    const onlineDto = plainToInstance(RecordInvoicePaymentDto, {
      amount: 15000,
      paymentMode: 'ONLINE',
      paymentMethod: 'RAZORPAY',
    });
    expect(await validate(onlineDto)).toHaveLength(0);

    const invalidDto = plainToInstance(RecordInvoicePaymentDto, {
      amount: 15000,
      paymentMode: 'UPI',
      paymentMethod: 'UPI',
    });
    const invalidErrors = await validate(invalidDto);
    expect(invalidErrors.length).toBeGreaterThan(0);
    expect(invalidErrors[0].property).toBe('paymentMode');
  });

  it('records partial OFFLINE UPI payment, prevents duplicate ref, and completes full payment', async () => {
    const payments: any[] = [];
    let currentInvoice = {
      id: 42,
      customerId: 10,
      invoiceNo: 'POS-2026-0042',
      totalAmount: 20000,
      paidAmount: 0,
      balanceAmount: 20000,
      status: 'UNPAID',
      paymentMode: 'NOT_PAID',
      billingCycle: 'MONTHLY',
      deletedAt: null,
    };

    const prismaMock: any = {
      invoice: {
        findFirst: jest.fn(async () => ({ ...currentInvoice, customer: { id: 10 } })),
        update: jest.fn(async ({ data }: any) => {
          currentInvoice = { ...currentInvoice, ...data };
          return currentInvoice;
        }),
      },
      invoicePayment: {
        findMany: jest.fn(async () => [...payments]),
        create: jest.fn(async ({ data }: any) => {
          const rec = { id: payments.length + 1, ...data };
          payments.unshift(rec);
          return rec;
        }),
      },
      auditLog: {
        create: jest.fn(async () => ({})),
      },
    };

    const svc = new InvoiceService(prismaMock);
    jest.spyOn(svc, 'findOne').mockImplementation(async () => currentInvoice as any);

    // 1. Partial UPI offline payment
    const res1 = await svc.recordPayment(
      10,
      42,
      {
        amount: 15000,
        paymentMode: 'OFFLINE',
        paymentMethod: 'UPI',
        transactionRef: 'UTR-UPI-001',
      },
      { id: 1, role: 'SUPER_ADMIN' },
    );
    expect(res1.payment.paymentMode).toBe('OFFLINE');
    expect(res1.payment.paymentMethod).toBe('UPI');
    expect(currentInvoice.paidAmount).toBe(15000);
    expect(currentInvoice.balanceAmount).toBe(5000);
    expect(currentInvoice.status).toBe('PARTIALLY_PAID');
    expect(currentInvoice.paymentMode).toBe('OFFLINE');

    // 2. Duplicate reference rejected
    await expect(
      svc.recordPayment(
        10,
        42,
        {
          amount: 5000,
          paymentMode: 'OFFLINE',
          paymentMethod: 'UPI',
          transactionRef: 'UTR-UPI-001',
        },
        { id: 1, role: 'SUPER_ADMIN' },
      ),
    ).rejects.toThrow(BadRequestException);

    // 3. Remaining balance paid via BANK_TRANSFER
    await svc.recordPayment(
      10,
      42,
      {
        amount: 5000,
        paymentMode: 'OFFLINE',
        paymentMethod: 'BANK_TRANSFER',
        transactionRef: 'NEFT-002',
      },
      { id: 1, role: 'SUPER_ADMIN' },
    );
    expect(currentInvoice.paidAmount).toBe(20000);
    expect(currentInvoice.balanceAmount).toBe(0);
    expect(currentInvoice.status).toBe('PAID');
    expect(currentInvoice.paymentMode).toBe('OFFLINE');
  });
});
