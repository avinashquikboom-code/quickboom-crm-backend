import { InvoiceStatus, SubscriptionBillingCycle, SubscriptionStatus } from '@prisma/client';
import { resolvePlanPriceForCycle } from '../subscription/billing-cycle.util';
import PDFDocument = require('pdfkit');
import { drawPdfHeaderLogo } from '../../common/utils/report-branding.util';
import * as fs from 'fs';
import * as path from 'path';
import { allocateReceiptLineItems, formatInrCurrency, ReceiptLineItem } from '../receipt/receipt.service';

export function roundCurrency(val: number): number {
  return Math.round((Number(val) || 0) * 100) / 100;
}

export function isOnlinePaymentMethod(method?: string | null): boolean {
  const m = String(method || '').trim().toUpperCase();
  return ['RAZORPAY', 'UPI', 'CARD', 'CREDIT_CARD', 'DEBIT_CARD', 'NET_BANKING', 'WALLET', 'ONLINE', 'PAYMENT_GATEWAY'].includes(m);
}

export function resolvePaymentModeFromTransactions(
  payments: Array<{ paymentMode?: string | null; paymentMethod?: string | null; status?: string | null; amount?: number; refundedAmount?: number }>,
): 'ONLINE' | 'OFFLINE' | 'MIXED' | 'NOT_PAID' {
  const settled = payments.filter((p) => {
    const s = String(p.status || 'CONFIRMED').toUpperCase();
    const net = Number(p.amount || 0) - Number(p.refundedAmount || 0);
    return (s === 'CONFIRMED' || s === 'SUCCESS' || s === 'PAID') && net > 0;
  });
  if (!settled.length) return 'NOT_PAID';

  let hasOnline = false;
  let hasOffline = false;
  for (const p of settled) {
    const mode = String(p.paymentMode || '').toUpperCase();
    if (mode === 'ONLINE' || (!mode && isOnlinePaymentMethod(p.paymentMethod))) {
      hasOnline = true;
    } else {
      hasOffline = true;
    }
  }
  if (hasOnline && hasOffline) return 'MIXED';
  if (hasOnline) return 'ONLINE';
  return 'OFFLINE';
}

export function computeNextBillingFromSubscription(sub: any): {
  nextBillingDate: Date | null;
  nextBillingAmount: number | null;
  billingCycle: string;
  renewalStatus: string;
  packageAmount: number;
  discount: number;
  tax: number;
} {
  if (!sub) {
    return {
      nextBillingDate: null,
      nextBillingAmount: null,
      billingCycle: 'ONE_TIME',
      renewalStatus: 'NOT_APPLICABLE',
      packageAmount: 0,
      discount: 0,
      tax: 0,
    };
  }

  const cycle = String(sub.billingCycle || 'MONTHLY').toUpperCase();
  const status = String(sub.status || '').toUpperCase();

  if (status === SubscriptionStatus.CANCELED || status === SubscriptionStatus.EXPIRED || !sub.autoRenew) {
    return {
      nextBillingDate: sub.endDate ? new Date(sub.endDate) : null,
      nextBillingAmount: null,
      billingCycle: cycle,
      renewalStatus: status === SubscriptionStatus.CANCELED ? 'CANCELLED' : !sub.autoRenew ? 'NON_RENEWING' : 'EXPIRED',
      packageAmount: 0,
      discount: 0,
      tax: 0,
    };
  }

  let basePrice = 0;
  if (sub.customPrice != null && Number(sub.customPrice) > 0) {
    basePrice = Number(sub.customPrice);
  } else if (sub.plan) {
    basePrice = roundCurrency(resolvePlanPriceForCycle(sub.plan, cycle, { allowFallback: true }));
  }

  let discount = 0;
  if (sub.coupon && sub.coupon.isActive !== false) {
    const pct = Number(sub.coupon.discountPct || 0);
    if (pct > 0) {
      discount = roundCurrency((basePrice * pct) / 100);
      if (sub.coupon.maximumDiscountAmount && discount > Number(sub.coupon.maximumDiscountAmount)) {
        discount = Number(sub.coupon.maximumDiscountAmount);
      }
    }
  } else if (sub.discountAmount && Number(sub.discountAmount) > 0) {
    discount = Number(sub.discountAmount);
  }

  const taxable = Math.max(0, roundCurrency(basePrice - discount));
  const tax = roundCurrency(taxable * 0.18);
  const estimatedTotal = roundCurrency(taxable + tax);

  return {
    nextBillingDate: sub.endDate ? new Date(sub.endDate) : null,
    nextBillingAmount: estimatedTotal,
    billingCycle: cycle,
    renewalStatus: sub.autoRenew ? 'AUTO_RENEW_ACTIVE' : 'MANUAL_RENEWAL',
    packageAmount: basePrice,
    discount,
    tax,
  };
}

export function resolveInvoiceDisplayStatus(inv: {
  status: InvoiceStatus | string;
  totalAmount: number;
  paidAmount: number;
  dueDate: Date | string;
}): {
  paymentStatus: string;
  isOverdue: boolean;
  progressPercent: number;
} {
  const rawStatus = String(inv.status || 'PENDING').toUpperCase();
  const total = roundCurrency(inv.totalAmount);
  const paid = roundCurrency(inv.paidAmount);
  const balance = Math.max(0, roundCurrency(total - paid));

  if (rawStatus === 'CANCELLED') {
    return { paymentStatus: 'CANCELLED', isOverdue: false, progressPercent: 0 };
  }
  if (rawStatus === 'DRAFT') {
    return { paymentStatus: 'DRAFT', isOverdue: false, progressPercent: 0 };
  }

  const due = inv.dueDate ? new Date(inv.dueDate) : null;
  const pastDue = Boolean(due && !isNaN(due.getTime()) && due.getTime() < Date.now() && balance > 0.01);

  if (balance <= 0.01 && total > 0) {
    return { paymentStatus: 'PAID', isOverdue: false, progressPercent: 100 };
  }
  if (paid > 0.01 && balance > 0.01) {
    const pct = total > 0 ? Math.min(99, Math.max(1, Math.round((paid / total) * 100))) : 0;
    return { paymentStatus: 'PARTIALLY_PAID', isOverdue: pastDue || rawStatus === 'OVERDUE', progressPercent: pct };
  }
  return {
    paymentStatus: 'UNPAID',
    isOverdue: pastDue || rawStatus === 'OVERDUE',
    progressPercent: 0,
  };
}

export async function generateInvoicePaymentReceiptPdfBuffer(params: {
  receiptNo: string;
  invoiceNo: string;
  customerName: string;
  customerEmail?: string;
  customerPhone?: string;
  customerGstin?: string | null;
  planName?: string;
  billingCycle?: string;
  items?: Array<{
    itemName?: string | null;
    product?: { name?: string | null } | null;
    billingCycle?: string | null;
    quantity?: number | null;
    unitPrice?: number | null;
    discount?: number | null;
    taxAmount?: number | null;
    total?: number | null;
  }>;
  paymentDate: Date;
  paymentMode: string;
  paymentMethod: string;
  transactionRef?: string | null;
  amountPaid: number;
  previouslyPaid?: number;
  invoiceTotal: number;
  totalPaidToDate: number;
  remainingBalance: number;
  paymentStatus?: string;
}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 45 });
    const chunks: Buffer[] = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const fontDirectories = [path.join(process.cwd(), 'dist/src/assets/fonts'), path.join(process.cwd(), 'dist/assets/fonts'), path.join(process.cwd(), 'src/assets/fonts')];
    const fontDirectory = fontDirectories.find((dir) => fs.existsSync(path.join(dir, 'Roboto-Regular.ttf')) && fs.existsSync(path.join(dir, 'Roboto-Bold.ttf')));
    if (fontDirectory) {
      doc.registerFont('Helvetica', path.join(fontDirectory, 'Roboto-Regular.ttf'));
      doc.registerFont('Helvetica-Bold', path.join(fontDirectory, 'Roboto-Bold.ttf'));
    }

    // Header brand strip
    doc.rect(0, 0, doc.page.width, 84).fill('#173D30');
    drawPdfHeaderLogo(doc, { x: 45, y: 18, maxWidth: 48, maxHeight: 48 });

    doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(20).text('PAYMENT RECEIPT', 45, 24, { align: 'right' });
    doc.font('Helvetica').fontSize(10).fillColor('#A7F3D0').text(`Receipt No: ${params.receiptNo}`, 45, 50, { align: 'right' });

    doc.moveDown(3);
    const yStart = 108;
    doc.fillColor('#111827').font('Helvetica-Bold').fontSize(12).text('QUIK BOOM MARKETING AGENCY', 45, yStart);
    doc.font('Helvetica').fontSize(9).fillColor('#4B5563').text(
      'FP 68, Gorwa Ankodia, 30MTRS, Canal Ring Road, Gorwa, Vadodara, Gujarat 391330\nsupport@quikboom.in',
      45,
      yStart + 18,
      { width: 265 },
    );

    doc.font('Helvetica-Bold').fontSize(10).fillColor('#111827').text('Received From:', 340, yStart);
    const customerLines = [
      params.customerName,
      params.customerEmail || '',
      params.customerPhone || '',
      params.customerGstin ? `GSTIN: ${params.customerGstin}` : '',
    ].filter(Boolean);
    doc.font('Helvetica').fontSize(9.5).fillColor('#374151').text(
      customerLines.join('\n'),
      340,
      yStart + 16,
      { width: 205 },
    );

    // Summary Box
    const boxY = 195;
    doc.roundedRect(45, boxY, 505, 102, 8).fillAndStroke('#F0FDF4', '#BBF7D0');
    doc.fillColor('#166534').font('Helvetica-Bold').fontSize(10).text('AMOUNT RECEIVED', 65, boxY + 16);
    doc.fillColor('#14532D').font('Helvetica-Bold').fontSize(24).text(formatInrCurrency(params.amountPaid), 65, boxY + 34);
    doc.fillColor('#15803D').font('Helvetica').fontSize(9).text(
      `Payment Date: ${new Date(params.paymentDate).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}`,
      65,
      boxY + 66,
    );

    doc.fillColor('#374151').font('Helvetica-Bold').fontSize(9).text('Invoice Reference:', 325, boxY + 16);
    doc.font('Helvetica').text(params.invoiceNo, 430, boxY + 16);
    doc.font('Helvetica-Bold').text('Payment Mode:', 325, boxY + 34);
    doc.font('Helvetica').text(`${params.paymentMode} (${params.paymentMethod})`, 430, boxY + 34);
    doc.font('Helvetica-Bold').text('Transaction Ref:', 325, boxY + 52);
    doc.font('Helvetica').text(params.transactionRef || '—', 430, boxY + 52);
    doc.font('Helvetica-Bold').text('Payment Status:', 325, boxY + 70);
    doc.font('Helvetica-Bold').fillColor('#166534').text(params.paymentStatus || (params.remainingBalance <= 0.01 ? 'PAID' : 'PARTIALLY PAID'), 430, boxY + 70);

    // Breakdown Table (All purchased plans/items)
    const drawPlanHeader = (yPos: number) => {
      doc.rect(45, yPos, 505, 24).fill('#F8FAFC');
      doc.fillColor('#475569').font('Helvetica-Bold').fontSize(8.5);
      doc.text('#', 53, yPos + 7, { width: 22 });
      doc.text('PLAN', 78, yPos + 7, { width: 145 });
      doc.text('BILLING CYCLE', 228, yPos + 7, { width: 75 });
      doc.text('BASE AMT', 308, yPos + 7, { width: 75, align: 'right' });
      doc.text('TAX', 388, yPos + 7, { width: 65, align: 'right' });
      doc.text('AMOUNT PAID', 458, yPos + 7, { width: 84, align: 'right' });
      return yPos + 28;
    };

    const allocatedItems: ReceiptLineItem[] = allocateReceiptLineItems(
      params.items || [],
      params.amountPaid,
      params.planName || 'Subscription Plan',
      params.billingCycle || 'MONTHLY',
      params.amountPaid,
      0,
    );

    let curY = drawPlanHeader(315);
    for (let idx = 0; idx < allocatedItems.length; idx++) {
      const item = allocatedItems[idx];
      doc.font('Helvetica').fontSize(9);
      const nameH = doc.heightOfString(item.planName, { width: 145 });
      const rowH = Math.max(22, nameH + 8);
      if (curY + rowH > doc.page.height - 140) {
        doc.addPage();
        curY = drawPlanHeader(45);
      }
      doc.fillColor('#1E293B').font('Helvetica').fontSize(9);
      doc.text(String(idx + 1), 53, curY + 2, { width: 22 });
      doc.font('Helvetica-Bold').text(item.planName, 78, curY + 2, { width: 145 });
      doc.font('Helvetica').text(item.billingCycle, 228, curY + 2, { width: 75 });
      doc.text(formatInrCurrency(item.baseAmount), 308, curY + 2, { width: 75, align: 'right' });
      doc.text(formatInrCurrency(item.taxAmount), 388, curY + 2, { width: 65, align: 'right' });
      doc.font('Helvetica-Bold').text(formatInrCurrency(item.amountPaid), 458, curY + 2, { width: 84, align: 'right' });
      curY += rowH;
    }

    if (curY + 135 > doc.page.height - 70) {
      doc.addPage();
      curY = 45;
    }
    curY += 8;
    const previouslyPaid =
      params.previouslyPaid != null
        ? params.previouslyPaid
        : Math.max(0, Number(params.totalPaidToDate || 0) - Number(params.amountPaid || 0));
    const summaryRows: Array<[string, string]> = [
      ['Invoice Total', formatInrCurrency(params.invoiceTotal)],
      ['Previously Paid', formatInrCurrency(previouslyPaid)],
      ['This Payment Settled', formatInrCurrency(params.amountPaid)],
      ['Total Paid to Date', formatInrCurrency(params.totalPaidToDate)],
      ['Remaining Outstanding Balance', formatInrCurrency(params.remainingBalance)],
    ];
    summaryRows.forEach(([label, val], idx) => {
      if (idx === summaryRows.length - 1) {
        doc.rect(45, curY - 4, 505, 24).fill('#F8FAFC');
      }
      doc.fillColor('#1E293B').font(idx === summaryRows.length - 1 ? 'Helvetica-Bold' : 'Helvetica').fontSize(9.5).text(label, 58, curY + 2);
      doc.font('Helvetica-Bold').text(val, 450, curY + 2, { width: 92, align: 'right' });
      curY += 24;
    });

    // Render footer safely inside printable margin (bottom margin is 45) so PDFKit never triggers an automatic blank page
    doc.fillColor('#64748B').font('Helvetica').fontSize(8.5).text(
      'This is a computer-generated payment receipt. Original tax invoice remains immutable.',
      45,
      doc.page.height - 62,
      { align: 'center', width: 505, lineBreak: false },
    );

    doc.end();
  });
}
