import { buildInvoicePricing, buildProposalPricing } from './customer-pricing.util';

/** Invoice shaped like pos-billing createBill output (tax per line after line discount; bill discount doesn't reduce tax). */
function posInvoice(o: {
  qty?: number;
  unit?: number;
  taxRate?: number;
  discountType?: 'PERCENTAGE' | 'FLAT';
  discountValue?: number;
  extra?: number;
}) {
  const qty = o.qty ?? 1;
  const unit = o.unit ?? 1000;
  const taxRate = o.taxRate ?? 0;
  const sub = qty * unit;
  const tax = (sub * taxRate) / 100;
  const dv = o.discountValue ?? 0;
  const disc = !dv ? 0 : o.discountType === 'PERCENTAGE' ? (sub * dv) / 100 : dv;
  const extra = o.extra ?? 0;
  const raw = Math.max(0, sub - disc) + tax + extra;
  const total = Math.round(raw);
  return {
    subTotal: sub,
    discount: disc,
    discountType: dv ? o.discountType : null,
    discountValue: dv || null,
    taxAmount: tax,
    extraCharges: extra,
    roundOff: total - raw,
    totalAmount: total,
    items: [{ planId: 1, quantity: qty, unitPrice: unit, taxRate, taxAmount: tax, billingCycle: 'MONTHLY' }],
  };
}

const sumRows = (p: ReturnType<typeof buildInvoicePricing>) =>
  Math.round((p.originalPrice - p.discountAmount + p.taxAmount + p.extraCharges + p.roundOff) * 100) / 100;

describe('buildInvoicePricing (POS invoice pass-through)', () => {
  it('no discount / no tax', () => {
    const p = buildInvoicePricing(posInvoice({}), 0, 1000);
    expect(p).toMatchObject({ originalPrice: 1000, discountAmount: 0, taxAmount: 0, finalPayable: 1000, outstanding: 1000, taxRate: 0 });
    expect(sumRows(p)).toBe(p.finalPayable);
  });
  it('percentage discount', () => {
    const p = buildInvoicePricing(posInvoice({ discountType: 'PERCENTAGE', discountValue: 10 }), 0, 900);
    expect(p).toMatchObject({ discountType: 'PERCENTAGE', discountValue: 10, discountAmount: 100, finalPayable: 900 });
    expect(sumRows(p)).toBe(900);
  });
  it('fixed discount', () => {
    const p = buildInvoicePricing(posInvoice({ discountType: 'FLAT', discountValue: 250 }), 0, 750);
    expect(p).toMatchObject({ discountType: 'FLAT', discountAmount: 250, finalPayable: 750 });
  });
  it('tax only', () => {
    const p = buildInvoicePricing(posInvoice({ taxRate: 18 }), 0, 1180);
    expect(p).toMatchObject({ taxRate: 18, taxAmount: 180, finalPayable: 1180 });
    expect(sumRows(p)).toBe(1180);
  });
  it('discount + tax keeps POS logic (bill discount does not reduce tax)', () => {
    const p = buildInvoicePricing(posInvoice({ taxRate: 18, discountType: 'PERCENTAGE', discountValue: 10 }), 0, 1080);
    expect(p.taxAmount).toBe(180);
    expect(p.finalPayable).toBe(1080);
    expect(sumRows(p)).toBe(1080);
  });
  it('discount + tax + extra charges, with round-off', () => {
    const p = buildInvoicePricing(posInvoice({ unit: 999.5, taxRate: 18, discountType: 'FLAT', discountValue: 99, extra: 50 }), 0, 0);
    expect(p.extraCharges).toBe(50);
    expect(sumRows(p)).toBe(p.finalPayable);
    expect(p.finalPayable).toBe(posInvoice({ unit: 999.5, taxRate: 18, discountType: 'FLAT', discountValue: 99, extra: 50 }).totalAmount);
  });
  it('full payment -> outstanding 0', () => {
    const p = buildInvoicePricing(posInvoice({ taxRate: 18 }), 1180, 0);
    expect(p).toMatchObject({ amountPaid: 1180, outstanding: 0 });
  });
  it('partial payment -> only outstanding is collectable', () => {
    const p = buildInvoicePricing(posInvoice({ taxRate: 18 }), 500, 680);
    expect(p.amountPaid + p.outstanding).toBe(p.finalPayable);
  });
  it('legacy invoice without discountType/Value: amount still shown', () => {
    const inv = { ...posInvoice({ discountType: 'FLAT', discountValue: 100 }), discountType: null, discountValue: null };
    const p = buildInvoicePricing(inv, 0, 900);
    expect(p).toMatchObject({ discountType: null, discountValue: null, discountAmount: 100 });
  });
});

describe('buildProposalPricing', () => {
  it('uses saved snapshot with 18% tax', () => {
    const p = buildProposalPricing({
      originalPrice: 1000, discountType: 'PERCENTAGE', discountValue: 10, discountAmount: 100,
      finalPayableAmount: 900, taxRate: 0.18, taxAmount: 162, totalWithTax: 1062, billingCycle: 'MONTHLY',
      items: [{ planId: 1, quantity: 1, unitPrice: 1000 }],
    });
    expect(p).toMatchObject({ originalPrice: 1000, discountAmount: 100, taxRate: 18, taxAmount: 162, finalPayable: 1062, amountPaid: 0 });
  });
});

describe('POS plan 9,999 with 20% discount (fully paid) – checkout never re-prices', () => {
  const inv = {
    subTotal: 9999,
    discount: 1999.8,
    discountType: 'PERCENTAGE',
    discountValue: 20,
    taxAmount: 0,
    extraCharges: 0,
    roundOff: -0.2,
    totalAmount: 7999,
    items: [{ planId: 1, quantity: 1, unitPrice: 9999, taxRate: 0, taxAmount: 0, billingCycle: 'YEARLY' }],
  };
  it('exposes the saved breakdown, paid and zero outstanding', () => {
    const p = buildInvoicePricing(inv, 7999, 0);
    expect(p).toMatchObject({
      originalPrice: 9999,
      discountAmount: 1999.8,
      discountValue: 20,
      taxAmount: 0,
      roundOff: -0.2,
      finalPayable: 7999,
      amountPaid: 7999,
      outstanding: 0,
    });
    expect(sumRows(p)).toBe(7999);
  });
  it('partial payment: outstanding is only the remainder', () => {
    const p = buildInvoicePricing(inv, 3000, 4999);
    expect(p.outstanding).toBe(4999);
    expect(p.amountPaid + p.outstanding).toBe(p.finalPayable);
  });
});
