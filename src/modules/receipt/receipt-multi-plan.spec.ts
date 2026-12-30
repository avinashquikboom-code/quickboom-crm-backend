import {
  allocateReceiptLineItems,
  ReceiptService,
} from './receipt.service';
import { generateInvoicePaymentReceiptPdfBuffer } from '../invoice/invoice-billing.helper';

describe('Multi-plan Payment Receipt PDF & Allocation', () => {
  it('allocates full payment across Basic (Quarterly) and Premium (Yearly) without duplication', () => {
    const items = allocateReceiptLineItems(
      [
        {
          itemName: 'Basic',
          billingCycle: 'QUARTERLY',
          quantity: 1,
          unitPrice: 15000,
          discount: 0,
          taxAmount: 0,
          total: 15000,
        },
        {
          itemName: 'Premium',
          billingCycle: 'YEARLY',
          quantity: 1,
          unitPrice: 95990,
          discount: 0,
          taxAmount: 0,
          total: 95990,
        },
      ],
      110990,
      'Basic',
      'QUARTERLY',
      110990,
      0,
    );

    expect(items).toHaveLength(2);
    expect(items[0]).toEqual({
      planName: 'Basic',
      billingCycle: 'Quarterly',
      baseAmount: 15000,
      taxAmount: 0,
      amountPaid: 15000,
    });
    expect(items[1]).toEqual({
      planName: 'Premium',
      billingCycle: 'Yearly',
      baseAmount: 95990,
      taxAmount: 0,
      amountPaid: 95990,
    });
  });

  it('allocates partial payment proportionally across multiple plans and sums exactly to transaction amount', () => {
    const items = allocateReceiptLineItems(
      [
        { itemName: 'Basic', billingCycle: 'QUARTERLY', quantity: 1, unitPrice: 10000, taxAmount: 1800, total: 11800 },
        { itemName: 'Premium', billingCycle: 'YEARLY', quantity: 1, unitPrice: 20000, taxAmount: 3600, total: 23600 },
      ],
      17700, // 50% partial payment
      'Basic',
      'QUARTERLY',
      15000,
      2700,
    );

    expect(items).toHaveLength(2);
    const sumPaid = items.reduce((s, i) => s + i.amountPaid, 0);
    expect(sumPaid).toBe(17700);
    expect(items[0].amountPaid).toBe(5900);
    expect(items[1].amountPaid).toBe(11800);
  });

  it('fetches all invoice items on InvoicePayment lookup and generates valid multi-plan receipt PDF', async () => {
    const prismaMock: any = {
      paymentHistory: { findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null) },
      customPlanOrder: { findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null) },
      invoicePayment: {
        findFirst: jest.fn(async () => ({
          id: 99,
          customerId: 122,
          amount: 110990,
          paymentMode: 'OFFLINE',
          paymentMethod: 'UPI',
          transactionRef: 'UTR-MULTI-1',
          receiptNo: 'QUIKBOOM-RECEIPT-2026-000099',
          status: 'CONFIRMED',
          paymentDate: new Date('2026-12-30T10:00:00.000Z'),
          invoice: {
            id: 50,
            invoiceNo: 'POS-2026-0050',
            totalAmount: 110990,
            taxAmount: 0,
            customer: { id: 122, name: 'Acme Studio', email: 'acme@example.com', phone: '9999988888' },
            items: [
              { itemName: 'Basic', billingCycle: 'QUARTERLY', quantity: 1, unitPrice: 15000, discount: 0, taxAmount: 0, total: 15000 },
              { itemName: 'Premium', billingCycle: 'YEARLY', quantity: 1, unitPrice: 95990, discount: 0, taxAmount: 0, total: 95990 },
            ],
          },
        })),
      },
    };

    const svc = new ReceiptService(prismaMock);
    const normalized = await svc.findPaymentByReceiptId('QUIKBOOM-RECEIPT-2026-000099', 122, { role: 'CUSTOMER', customerId: 122 });
    expect(normalized.items).toHaveLength(2);
    expect(normalized.items.map((i) => i.planName)).toEqual(['Basic', 'Premium']);

    const pdfBuf = await svc.generateReceiptPdfBuffer(normalized, normalized.receiptNumber);
    expect(pdfBuf.subarray(0, 5).toString('ascii')).toBe('%PDF-');

    const invReceiptBuf = await generateInvoicePaymentReceiptPdfBuffer({
      receiptNo: 'QUIKBOOM-RECEIPT-2026-000099',
      invoiceNo: 'POS-2026-0050',
      customerName: 'Acme Studio',
      paymentDate: new Date('2026-12-30T10:00:00.000Z'),
      paymentMode: 'OFFLINE',
      paymentMethod: 'UPI',
      amountPaid: 110990,
      invoiceTotal: 110990,
      totalPaidToDate: 110990,
      remainingBalance: 0,
      items: [
        { itemName: 'Basic', billingCycle: 'QUARTERLY', quantity: 1, unitPrice: 15000, discount: 0, taxAmount: 0, total: 15000 },
        { itemName: 'Premium', billingCycle: 'YEARLY', quantity: 1, unitPrice: 95990, discount: 0, taxAmount: 0, total: 95990 },
      ],
    });
    expect(invReceiptBuf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
  });
});
