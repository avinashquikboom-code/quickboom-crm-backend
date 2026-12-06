import PDFDocument = require('pdfkit');
import { drawPdfHeaderLogo } from './report-branding.util';

const BRAND_DARK = '#163A2E';
const BRAND_ACCENT = '#16A34A';
const SOFT_BG = '#F0FDF4';
const CARD_BG = '#F8FAFC';
const BORDER = '#DCE5E1';
const TEXT = '#0F172A';
const TEXT_SECONDARY = '#475569';
const TEXT_MUTED = '#64748B';

const MARGIN = 40;
const FOOTER_SPACE = 54;

const safe = (value: string) => String(value || '').replace(/₹\s*/g, 'INR ');

function formatInr(amount: number): string {
  const num = Number(amount || 0);
  return `INR ${num.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatDate(value?: Date | string | null): string {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  });
}

export interface PosProposalPdfInput {
  proposalNumber: string;
  status: string;
  posDate: Date | string;
  packageStartDate?: Date | string | null;
  packageEndDate?: Date | string | null;
  customerName: string;
  customerPhone?: string | null;
  customerEmail?: string | null;
  subtotal: number;
  discountType: string;
  discountValue: number;
  discountAmount: number;
  netTotal: number;
  notes?: string | null;
  companyName: string;
  companyPhone?: string | null;
  companyEmail?: string | null;
  companyAddress?: string | null;
  items: Array<{
    planName: string;
    planType: string;
    quantity: number;
    unitPrice: number;
    lineTotal: number;
  }>;
}

export async function generatePosProposalPdfBuffer(
  data: PosProposalPdfInput,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      bufferPages: true,
      margins: { top: MARGIN, left: MARGIN, right: MARGIN, bottom: FOOTER_SPACE },
      info: {
        Title: `Proposal ${data.proposalNumber}`,
        Author: data.companyName || 'QB Suite',
        CreationDate: new Date(data.posDate || Date.now()),
      },
    });

    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const pageWidth = doc.page.width;
    const contentWidth = pageWidth - MARGIN * 2;
    const pageBottom = () => doc.page.height - FOOTER_SPACE;

    // Header banner
    doc.rect(0, 0, pageWidth, 102).fill(BRAND_DARK);
    doc.rect(0, 98, pageWidth, 4).fill(BRAND_ACCENT);

    const logoResult = drawPdfHeaderLogo(doc, { x: MARGIN, y: 18, maxWidth: 44, maxHeight: 44 });
    const titleX = logoResult.rendered ? logoResult.textStartX : MARGIN;

    doc
      .fillColor('#FFFFFF')
      .font('Helvetica-Bold')
      .fontSize(16)
      .text(safe(data.companyName || 'QB Suite'), titleX, 20, { width: 280 });

    const contactLine = [data.companyPhone, data.companyEmail].filter(Boolean).join(' • ');
    if (contactLine) {
      doc
        .fillColor('#CBD5E1')
        .font('Helvetica')
        .fontSize(8.5)
        .text(safe(contactLine), titleX, 42, { width: 290 });
    }
    if (data.companyAddress) {
      doc
        .fillColor('#94A3B8')
        .font('Helvetica')
        .fontSize(8)
        .text(safe(data.companyAddress), titleX, 55, { width: 290, lineGap: 1 });
    }

    // Right header: Proposal badge
    doc
      .fillColor('#86EFAC')
      .font('Helvetica-Bold')
      .fontSize(9)
      .text('COMMERCIAL PROPOSAL', pageWidth - MARGIN - 190, 20, {
        width: 190,
        align: 'right',
      });
    doc
      .fillColor('#FFFFFF')
      .font('Helvetica-Bold')
      .fontSize(14)
      .text(safe(data.proposalNumber), pageWidth - MARGIN - 190, 35, {
        width: 190,
        align: 'right',
      });
    doc
      .fillColor('#E2E8F0')
      .font('Helvetica')
      .fontSize(8.5)
      .text(`Date: ${formatDate(data.posDate)}  |  Status: ${data.status}`, pageWidth - MARGIN - 210, 56, {
        width: 210,
        align: 'right',
      });

    let y = 120;

    // Customer & Schedule Cards
    const halfW = (contentWidth - 14) / 2;
    const cardH = 88;

    // Left Card: Prepared For
    doc
      .roundedRect(MARGIN, y, halfW, cardH, 8)
      .fillAndStroke(CARD_BG, BORDER);
    doc
      .fillColor(BRAND_ACCENT)
      .font('Helvetica-Bold')
      .fontSize(8)
      .text('PREPARED FOR', MARGIN + 12, y + 10);
    doc
      .fillColor(TEXT)
      .font('Helvetica-Bold')
      .fontSize(11)
      .text(safe(data.customerName), MARGIN + 12, y + 24, { width: halfW - 24 });
    doc
      .fillColor(TEXT_SECONDARY)
      .font('Helvetica')
      .fontSize(8.5)
      .text(`Phone: ${safe(data.customerPhone || '—')}`, MARGIN + 12, y + 46, {
        width: halfW - 24,
      })
      .text(`Email: ${safe(data.customerEmail || '—')}`, MARGIN + 12, y + 60, {
        width: halfW - 24,
      });

    // Right Card: Package Schedule
    const rightX = MARGIN + halfW + 14;
    doc
      .roundedRect(rightX, y, halfW, cardH, 8)
      .fillAndStroke(SOFT_BG, BORDER);
    doc
      .fillColor(BRAND_DARK)
      .font('Helvetica-Bold')
      .fontSize(8)
      .text('PROPOSAL & PACKAGE DATES', rightX + 12, y + 10);
    doc
      .fillColor(TEXT_SECONDARY)
      .font('Helvetica')
      .fontSize(8.5)
      .text(`Proposal Date: ${formatDate(data.posDate)}`, rightX + 12, y + 28)
      .text(`Package Start: ${formatDate(data.packageStartDate)}`, rightX + 12, y + 44)
      .text(`Package End: ${formatDate(data.packageEndDate)}`, rightX + 12, y + 60);

    y += cardH + 20;

    // Items Table Header
    const colPlanW = contentWidth - 260;
    const colTypeW = 75;
    const colQtyW = 40;
    const colUnitW = 70;
    const colTotalW = 75;

    const drawTableHeader = (topY: number) => {
      doc.rect(MARGIN, topY, contentWidth, 26).fill(BRAND_DARK);
      doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(8.5);
      doc.text('PLAN / ITEM NAME', MARGIN + 10, topY + 8, { width: colPlanW - 12 });
      doc.text('TYPE', MARGIN + colPlanW, topY + 8, { width: colTypeW });
      doc.text('QTY', MARGIN + colPlanW + colTypeW, topY + 8, { width: colQtyW, align: 'right' });
      doc.text('UNIT PRICE', MARGIN + colPlanW + colTypeW + colQtyW, topY + 8, {
        width: colUnitW,
        align: 'right',
      });
      doc.text('TOTAL', MARGIN + colPlanW + colTypeW + colQtyW + colUnitW, topY + 8, {
        width: colTotalW - 10,
        align: 'right',
      });
      return topY + 26;
    };

    y = drawTableHeader(y);

    // Table Rows
    const items = Array.isArray(data.items) ? data.items : [];
    items.forEach((item, idx) => {
      const nameText = safe(item.planName || 'Plan');
      const nameHeight = doc.heightOfString(nameText, { width: colPlanW - 14 });
      const rowH = Math.max(26, nameHeight + 12);

      if (y + rowH > pageBottom() - 20) {
        doc.addPage();
        y = drawTableHeader(MARGIN);
      }

      if (idx % 2 === 1) {
        doc.rect(MARGIN, y, contentWidth, rowH).fill('#F8FAFC');
      }
      doc
        .moveTo(MARGIN, y + rowH)
        .lineTo(MARGIN + contentWidth, y + rowH)
        .strokeColor(BORDER)
        .lineWidth(0.5)
        .stroke();

      doc.fillColor(TEXT).font('Helvetica-Bold').fontSize(9);
      doc.text(nameText, MARGIN + 10, y + 7, { width: colPlanW - 14 });

      doc.fillColor(TEXT_SECONDARY).font('Helvetica').fontSize(8.5);
      doc.text(safe(item.planType || 'MONTHLY'), MARGIN + colPlanW, y + 7, { width: colTypeW });
      doc.text(String(item.quantity || 1), MARGIN + colPlanW + colTypeW, y + 7, {
        width: colQtyW,
        align: 'right',
      });
      doc.text(formatInr(item.unitPrice), MARGIN + colPlanW + colTypeW + colQtyW, y + 7, {
        width: colUnitW,
        align: 'right',
      });
      doc.fillColor(TEXT).font('Helvetica-Bold').fontSize(9);
      doc.text(
        formatInr(item.lineTotal),
        MARGIN + colPlanW + colTypeW + colQtyW + colUnitW,
        y + 7,
        { width: colTotalW - 10, align: 'right' },
      );

      y += rowH;
    });

    y += 18;

    if (y + 130 > pageBottom()) {
      doc.addPage();
      y = MARGIN;
    }

    // Totals Box (right aligned)
    const totalsW = 240;
    const totalsX = MARGIN + contentWidth - totalsW;
    doc.roundedRect(totalsX, y, totalsW, 92, 8).fillAndStroke(SOFT_BG, BORDER);

    doc.fillColor(TEXT_SECONDARY).font('Helvetica').fontSize(9);
    doc.text('Subtotal', totalsX + 14, y + 14);
    doc.fillColor(TEXT).font('Helvetica-Bold').text(formatInr(data.subtotal), totalsX + 14, y + 14, {
      width: totalsW - 28,
      align: 'right',
    });

    const discountLabel =
      data.discountType === 'PERCENTAGE'
        ? `Discount (${Number(data.discountValue || 0)}%)`
        : 'Discount (Fixed)';
    doc.fillColor(TEXT_SECONDARY).font('Helvetica').fontSize(9);
    doc.text(discountLabel, totalsX + 14, y + 34);
    doc.fillColor('#DC2626').font('Helvetica-Bold').text(`- ${formatInr(data.discountAmount)}`, totalsX + 14, y + 34, {
      width: totalsW - 28,
      align: 'right',
    });

    doc
      .moveTo(totalsX + 14, y + 54)
      .lineTo(totalsX + totalsW - 14, y + 54)
      .strokeColor(BORDER)
      .stroke();

    doc.fillColor(BRAND_DARK).font('Helvetica-Bold').fontSize(11);
    doc.text('Net Total', totalsX + 14, y + 64);
    doc.fillColor(BRAND_ACCENT).font('Helvetica-Bold').fontSize(12);
    doc.text(formatInr(data.netTotal), totalsX + 14, y + 63, {
      width: totalsW - 28,
      align: 'right',
    });

    // Notes (left side beside totals)
    if (data.notes) {
      doc.fillColor(BRAND_DARK).font('Helvetica-Bold').fontSize(9).text('NOTES', MARGIN, y + 4);
      doc
        .fillColor(TEXT_SECONDARY)
        .font('Helvetica')
        .fontSize(8.5)
        .text(safe(data.notes), MARGIN, y + 18, { width: contentWidth - totalsW - 24 });
    }

    // Page numbering footer across all pages
    const range = doc.bufferedPageRange();
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(range.start + i);
      const prevBottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      const footerY = doc.page.height - 34;
      doc
        .moveTo(MARGIN, footerY - 8)
        .lineTo(pageWidth - MARGIN, footerY - 8)
        .strokeColor(BORDER)
        .lineWidth(0.5)
        .stroke();
      doc
        .fillColor(TEXT_MUTED)
        .font('Helvetica')
        .fontSize(8)
        .text(
          `${safe(data.companyName || 'QB Suite')} • Proposal ${safe(data.proposalNumber)}`,
          MARGIN,
          footerY,
          { lineBreak: false },
        );
      doc.text(`Page ${i + 1} of ${range.count}`, MARGIN, footerY, {
        width: contentWidth,
        align: 'right',
        lineBreak: false,
      });
      doc.page.margins.bottom = prevBottom;
    }

    doc.end();
  });
}
