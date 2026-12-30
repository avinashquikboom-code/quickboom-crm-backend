import { PosBillingService } from './pos-billing.service';

describe('PosBillingService order paymentModeDisplay & canonical amounts', () => {
  const makeServiceWithOrders = (orders: any[]) => {
    const prismaMock: any = {
      invoice: {
        findMany: jest.fn(async () => orders),
        count: jest.fn(async () => orders.length),
        aggregate: jest.fn(async () => ({
          _sum: {
            totalAmount: orders.reduce((s, o) => s + Number(o.totalAmount || 0), 0),
            paidAmount: 0,
            balanceAmount: 0,
          },
        })),
      },
      employee: {
        findMany: jest.fn(async () => []),
      },
    };
    return new PosBillingService(prismaMock);
  };

  it('derives UPI, Cash, Multiple, and Pay Later without exposing NOT_PAID or PAY_LATER', async () => {
    const svc = makeServiceWithOrders([
      {
        id: 1,
        invoiceNo: 'POS-1',
        totalAmount: 29118.88,
        paidAmount: 0,
        balanceAmount: 29118.88,
        paymentMode: 'NOT_PAID',
        status: 'PARTIALLY_PAID',
        payments: [
          { id: 1, amount: 15000, refundedAmount: 0, status: 'CONFIRMED', paymentMode: 'OFFLINE', paymentMethod: 'UPI' },
        ],
      },
      {
        id: 2,
        invoiceNo: 'POS-2',
        totalAmount: 9999,
        paidAmount: 0,
        balanceAmount: 9999,
        paymentMode: 'PAY_LATER',
        status: 'UNPAID',
        payments: [
          { id: 2, amount: 9999, refundedAmount: 0, status: 'FAILED', paymentMode: 'ONLINE', paymentMethod: 'RAZORPAY' },
        ],
      },
      {
        id: 3,
        invoiceNo: 'POS-3',
        totalAmount: 25000,
        paidAmount: 25000,
        balanceAmount: 0,
        paymentMode: 'OFFLINE',
        status: 'PAID',
        payments: [
          { id: 3, amount: 15000, refundedAmount: 0, status: 'CONFIRMED', paymentMode: 'OFFLINE', paymentMethod: 'UPI' },
          { id: 4, amount: 10000, refundedAmount: 0, status: 'CONFIRMED', paymentMode: 'OFFLINE', paymentMethod: 'CASH' },
        ],
      },
      {
        id: 4,
        invoiceNo: 'POS-4',
        totalAmount: 5000,
        paidAmount: 0,
        balanceAmount: 5000,
        paymentMode: 'OFFLINE',
        status: 'REFUNDED',
        payments: [
          { id: 5, amount: 5000, refundedAmount: 5000, status: 'CONFIRMED', paymentMode: 'OFFLINE', paymentMethod: 'CASH' },
        ],
      },
    ]);

    const res = await svc.listOrders({}, { id: 1, role: 'SUPER_ADMIN' });
    const [o1, o2, o3, o4] = res.items;

    expect(o1.paidAmount).toBe(15000);
    expect(o1.remainingAmount).toBe(14118.88);
    expect(o1.paymentModeDisplay).toBe('UPI');

    expect(o2.paidAmount).toBe(0);
    expect(o2.remainingAmount).toBe(9999);
    expect(o2.paymentModeDisplay).toBe('Pay Later');

    expect(o3.paidAmount).toBe(25000);
    expect(o3.remainingAmount).toBe(0);
    expect(o3.paymentModeDisplay).toBe('Multiple');
    expect(o3.paymentMethodBreakdown).toHaveLength(2);

    expect(o4.paidAmount).toBe(0);
    expect(o4.remainingAmount).toBe(5000);
    expect(o4.paymentModeDisplay).toBe('Pay Later');
  });
});
