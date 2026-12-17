/**
 * Pricing breakdown shown to the Customer App for a plan that Admin POS priced.
 *
 * Pass-through, never a recalculation: every figure is read from what POS already persisted
 * (Invoice.subTotal / discount / taxAmount / extraCharges / roundOff / totalAmount, or the saved
 * PosProposal snapshot). The rows therefore add up exactly the way the POS bill does:
 *
 *   originalPrice - discountAmount + taxAmount + extraCharges + roundOff = finalPayable
 *
 * POS tax is computed per line after line discounts (a bill-level discount does not reduce it), so no
 * separate "taxable amount" is derived here that could disagree with the invoice.
 */
const round2 = (v: any) => Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;

export interface PlanPricing {
  source: 'POS_INVOICE' | 'POS_PROPOSAL';
  currency: string;
  /** Sum of unit price x quantity before any discount. */
  originalPrice: number;
  unitPrice: number | null;
  quantity: number | null;
  billingCycle: string | null;
  /** Bill-level discount as entered in POS: PERCENTAGE | FLAT (null when unknown / none). */
  discountType: string | null;
  discountValue: number | null;
  /** Total discount in rupees (line + bill-level). */
  discountAmount: number;
  /** Tax % when every taxed line shares one rate; null for mixed rates. */
  taxRate: number | null;
  taxAmount: number;
  extraCharges: number;
  roundOff: number;
  finalPayable: number;
  amountPaid: number;
  outstanding: number;
}

/** POS invoice (Invoice + InvoiceItem rows). `received` is the confirmed amount paid so far. */
export function buildInvoicePricing(invoice: any, received: number, outstanding: number): PlanPricing {
  const items: any[] = Array.isArray(invoice?.items) ? invoice.items : [];
  const taxed = items.filter((i) => Number(i.taxAmount || 0) > 0.001 || Number(i.taxRate || 0) > 0);
  const rates = Array.from(new Set(taxed.map((i) => round2(i.taxRate))));
  const planItems = items.filter((i) => i.planId);
  const lines = planItems.length > 0 ? planItems : items;
  const qty = lines.reduce((s, i) => s + Number(i.quantity || 0), 0);
  const discountValue = invoice?.discountValue != null ? Number(invoice.discountValue) : null;
  return {
    source: 'POS_INVOICE',
    currency: 'INR',
    originalPrice: round2(invoice?.subTotal),
    unitPrice: lines.length === 1 ? round2(lines[0].unitPrice) : null,
    quantity: qty > 0 ? qty : null,
    billingCycle: invoice?.billingCycle ?? lines[0]?.billingCycle ?? null,
    discountType: invoice?.discountType ?? null,
    discountValue: discountValue != null && discountValue > 0 ? discountValue : null,
    discountAmount: round2(invoice?.discount),
    taxRate: rates.length === 1 ? rates[0] : taxed.length === 0 ? 0 : null,
    taxAmount: round2(invoice?.taxAmount),
    extraCharges: round2(invoice?.extraCharges),
    roundOff: round2(invoice?.roundOff),
    finalPayable: round2(invoice?.totalAmount),
    amountPaid: round2(received),
    outstanding: round2(outstanding),
  };
}

/** Saved POS proposal snapshot (offer built by buildPosProposalOffer). Nothing is paid yet. */
export function buildProposalPricing(offer: any): PlanPricing {
  const net = Number(offer?.finalPayableAmount ?? 0);
  const tax = Number(offer?.taxAmount ?? 0);
  const total = Number(offer?.totalWithTax ?? net + tax);
  const first = Array.isArray(offer?.items) ? offer.items.find((i: any) => i.planId) || offer.items[0] : null;
  return {
    source: 'POS_PROPOSAL',
    currency: offer?.currency || 'INR',
    originalPrice: round2(offer?.originalPrice),
    unitPrice: first ? round2(first.unitPrice) : null,
    quantity: offer?.quantity ?? (first ? Number(first.quantity || 1) : null),
    billingCycle: offer?.billingCycle ?? null,
    discountType: offer?.discountType ?? null,
    discountValue: Number(offer?.discountValue || 0) > 0 ? Number(offer.discountValue) : null,
    discountAmount: round2(offer?.discountAmount),
    taxRate: offer?.taxRate != null ? round2(Number(offer.taxRate) * 100) : null,
    taxAmount: round2(tax),
    extraCharges: 0,
    roundOff: 0,
    finalPayable: round2(total),
    amountPaid: 0,
    outstanding: round2(total),
  };
}
