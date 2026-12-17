import { FinancialMetricsService } from './financial-metrics.service';

describe('FinancialMetricsService – POS Invoice GST Preservation', () => {
  const fm = new FinancialMetricsService({} as any);

  it('never adds 18% GST to a POS invoice when POS tax is zero', () => {
    const calc = fm.computeAuthoritativeInvoice({
      id: 1,
      source: 'POS',
      subTotal: 9999,
      taxAmount: 0,
      totalAmount: 9999,
      paidAmount: 9999,
      status: 'PAID',
      items: [{ description: 'Basic Plan', quantity: 1, unitPrice: 9999, amount: 9999 }],
      payments: [{ amount: 9999, status: 'PAID', paymentMode: 'ONLINE' }],
    });

    expect(calc.subTotal).toBe(9999);
    expect(calc.taxAmount).toBe(0);
    expect(calc.totalAmount).toBe(9999);
    expect(calc.balanceAmount).toBe(0);
  });

  it('preserves explicit POS GST when applied', () => {
    const calc = fm.computeAuthoritativeInvoice({
      id: 2,
      source: 'POS',
      subTotal: 9999,
      taxAmount: 1800,
      totalAmount: 11799,
      paidAmount: 0,
      status: 'PENDING',
      items: [{ description: 'Basic Plan', quantity: 1, unitPrice: 9999, amount: 9999 }],
      payments: [],
    });

    expect(calc.subTotal).toBe(9999);
    expect(calc.taxAmount).toBe(1800);
    expect(calc.totalAmount).toBe(11799);
  });

  it('never back-calculates 1.18 GST when POS subTotal is 0 and taxAmount is 0', () => {
    const calc = fm.computeAuthoritativeInvoice({
      id: 3,
      source: 'POS',
      subTotal: 0,
      taxAmount: 0,
      totalAmount: 9999,
      paidAmount: 0,
      status: 'PENDING',
      items: [],
      payments: [],
    });

    expect(calc.subTotal).toBe(9999);
    expect(calc.taxAmount).toBe(0);
    expect(calc.totalAmount).toBe(9999);
  });
});
