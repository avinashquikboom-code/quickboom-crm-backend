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
    planCode?: string | null;
    planType: string;
    duration?: string | null;
    description?: string | null;
    userLimit?: number | null;
    leadLimit?: number | null;
    storageQuota?: string | null;
    features?: string[];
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

    const addContinuationPage = () => {
      doc.addPage();
      doc.rect(0, 0, pageWidth, 42).fill(BRAND_DARK);
      doc.rect(0, 39, pageWidth, 3).fill(BRAND_ACCENT);
      doc
        .fillColor('#FFFFFF')
        .font('Helvetica-Bold')
        .fontSize(10.5)
        .text(safe(data.companyName || 'QB Suite'), MARGIN, 14, { width: 280, lineBreak: false });
      doc
        .fillColor('#CBD5E1')
        .font('Helvetica')
        .fontSize(8.5)
        .text(
          `COMMERCIAL PROPOSAL  •  ${safe(data.proposalNumber)}`,
          pageWidth - MARGIN - 240,
          15,
          { width: 240, align: 'right', lineBreak: false },
        );
      return 58;
    };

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
        y = addContinuationPage();
        y = drawTableHeader(y);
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
      y = addContinuationPage();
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

    y += 108;

    // SUBSCRIPTION PLAN DETAILS section
    const detailedItems = items.filter(
      (it) =>
        Boolean(String(it.description || '').trim()) ||
        (Array.isArray(it.features) && it.features.length > 0) ||
        Number(it.userLimit || 0) > 0 ||
        Number(it.leadLimit || 0) > 0 ||
        Boolean(String(it.storageQuota || '').trim()) ||
        Boolean(String(it.duration || '').trim()),
    );

    if (detailedItems.length > 0) {
      if (y + 70 > pageBottom()) {
        y = addContinuationPage();
      }

      doc
        .fillColor(BRAND_DARK)
        .font('Helvetica-Bold')
        .fontSize(11)
        .text('SUBSCRIPTION PLAN DETAILS', MARGIN, y);
      doc
        .moveTo(MARGIN, y + 16)
        .lineTo(MARGIN + contentWidth, y + 16)
        .strokeColor(BRAND_ACCENT)
        .lineWidth(1.5)
        .stroke();

      y += 26;

      for (const item of detailedItems) {
        const features = Array.isArray(item.features) ? item.features : [];
        const quotaParts = [
          item.userLimit ? `Users Limit: ${item.userLimit}` : null,
          item.leadLimit ? `Leads Limit: ${item.leadLimit.toLocaleString('en-IN')}` : null,
          item.storageQuota ? item.storageQuota : null,
        ].filter(Boolean) as string[];

        const descText = item.description ? safe(item.description) : '';
        const descHeight = descText
          ? doc.heightOfString(descText, { width: contentWidth - 28, fontSize: 8.5 } as any)
          : 0;
        const featuresHeight = features.reduce((sum, f) => {
          return sum + doc.heightOfString(`• ${safe(f)}`, { width: contentWidth - 36 }) + 3;
        }, 0);

        const cardHeight =
          44 +
          (descHeight > 0 ? descHeight + 8 : 0) +
          (quotaParts.length > 0 ? 18 : 0) +
          (features.length > 0 ? 18 + featuresHeight : 0) +
          14;

        if (y + cardHeight > pageBottom()) {
          y = addContinuationPage();
        }

        doc
          .roundedRect(MARGIN, y, contentWidth, cardHeight, 8)
          .fillAndStroke('#FFFFFF', BORDER);
        doc
          .rect(MARGIN, y, contentWidth, 28)
          .fill(SOFT_BG);

        const headingText = item.planCode
          ? `${safe(item.planName)} (${safe(item.planCode)})`
          : safe(item.planName);
        doc
          .fillColor(BRAND_DARK)
          .font('Helvetica-Bold')
          .fontSize(10.5)
          .text(headingText, MARGIN + 12, y + 8, { width: contentWidth - 210 });

        doc
          .fillColor(BRAND_ACCENT)
          .font('Helvetica-Bold')
          .fontSize(9.5)
          .text(
            `${item.quantity} x ${formatInr(item.unitPrice)} = ${formatInr(item.lineTotal)}`,
            MARGIN + contentWidth - 200,
            y + 9,
            { width: 188, align: 'right' },
          );

        let innerY = y + 34;

        const metaLine = [
          `Plan Type: ${safe(item.planType || 'MONTHLY')}`,
          item.duration ? `Duration / Validity: ${safe(item.duration)}` : null,
        ]
          .filter(Boolean)
          .join('   |   ');
        doc
          .fillColor(TEXT_MUTED)
          .font('Helvetica-Bold')
          .fontSize(8)
          .text(metaLine, MARGIN + 12, innerY, { width: contentWidth - 24 });
        innerY += 14;

        if (descText) {
          doc
            .fillColor(TEXT_SECONDARY)
            .font('Helvetica')
            .fontSize(8.5)
            .text(descText, MARGIN + 12, innerY, { width: contentWidth - 24 });
          innerY += descHeight + 8;
        }

        if (quotaParts.length > 0) {
          doc
            .fillColor(BRAND_DARK)
            .font('Helvetica-Bold')
            .fontSize(8)
            .text(`Quotas & Limits: ${quotaParts.join('  •  ')}`, MARGIN + 12, innerY, {
              width: contentWidth - 24,
            });
          innerY += 16;
        }

        if (features.length > 0) {
          doc
            .fillColor(BRAND_DARK)
            .font('Helvetica-Bold')
            .fontSize(8.5)
            .text('Features & Inclusions:', MARGIN + 12, innerY);
          innerY += 14;

          for (const feat of features) {
            const line = `• ${safe(feat)}`;
            const lineH = doc.heightOfString(line, { width: contentWidth - 36 });
            doc
              .fillColor(TEXT)
              .font('Helvetica')
              .fontSize(8.5)
              .text(line, MARGIN + 18, innerY, { width: contentWidth - 36 });
            innerY += lineH + 3;
          }
        }

        y += cardHeight + 12;
      }
    }

    // Dedicated final A4 page for TERMS & CONDITIONS
    doc.addPage();
    doc.rect(0, 0, pageWidth, 102).fill(BRAND_DARK);
    doc.rect(0, 98, pageWidth, 4).fill(BRAND_ACCENT);

    const termsLogo = drawPdfHeaderLogo(doc, { x: MARGIN, y: 18, maxWidth: 44, maxHeight: 44 });
    const termsTitleX = termsLogo.rendered ? termsLogo.textStartX : MARGIN;

    doc
      .fillColor('#FFFFFF')
      .font('Helvetica-Bold')
      .fontSize(15)
      .text(safe(data.companyName || 'QUIK BOOM MARKETING AGENCY'), termsTitleX, 20, { width: 290 });

    if (contactLine) {
      doc
        .fillColor('#CBD5E1')
        .font('Helvetica')
        .fontSize(8.5)
        .text(safe(contactLine), termsTitleX, 42, { width: 290 });
    }
    if (data.companyAddress) {
      doc
        .fillColor('#94A3B8')
        .font('Helvetica')
        .fontSize(8)
        .text(safe(data.companyAddress), termsTitleX, 55, { width: 290, lineGap: 1 });
    }

    doc
      .fillColor('#86EFAC')
      .font('Helvetica-Bold')
      .fontSize(9)
      .text('COMMERCIAL PROPOSAL', pageWidth - MARGIN - 200, 20, {
        width: 200,
        align: 'right',
      });
    doc
      .fillColor('#FFFFFF')
      .font('Helvetica-Bold')
      .fontSize(13.5)
      .text(safe(data.proposalNumber), pageWidth - MARGIN - 200, 35, {
        width: 200,
        align: 'right',
      });
    doc
      .fillColor('#E2E8F0')
      .font('Helvetica')
      .fontSize(8.5)
      .text(`Client: ${safe(data.customerName || 'Customer')}`, pageWidth - MARGIN - 220, 56, {
        width: 220,
        align: 'right',
      });

    let termsSectionY = 128;

    doc
      .fillColor(BRAND_DARK)
      .font('Helvetica-Bold')
      .fontSize(13)
      .text('TERMS & CONDITIONS', MARGIN, termsSectionY);
    doc
      .moveTo(MARGIN, termsSectionY + 20)
      .lineTo(MARGIN + contentWidth, termsSectionY + 20)
      .strokeColor(BRAND_ACCENT)
      .lineWidth(2)
      .stroke();

    termsSectionY += 34;

    const termsClauses = [
      '1. All services will be provided as per the agreed package. Any additional work or services will be charged separately.',
      '2. A 50% advance payment is mandatory to initiate the project. All payments are non-refundable once the work has commenced.',
      '3. Project timelines are subject to the timely submission of required information, content, and approvals by the client.',
      '4. The agency does not guarantee specific results, sales, leads, or business growth.',
    ];

    doc.font('Helvetica').fontSize(10);
    const clauseHeights = termsClauses.map((clause) =>
      doc.heightOfString(clause, { width: contentWidth - 40, lineGap: 3.5 }),
    );
    const clausePadding = 16;
    const termsBoxHeight =
      28 +
      clauseHeights.reduce((sum, h) => sum + h + clausePadding * 2, 0);

    doc
      .roundedRect(MARGIN, termsSectionY, contentWidth, termsBoxHeight, 10)
      .fillAndStroke('#FFFFFF', BORDER);
    doc
      .rect(MARGIN, termsSectionY, contentWidth, 8)
      .fill(SOFT_BG);

    let termsY = termsSectionY + 22;
    for (let idx = 0; idx < termsClauses.length; idx++) {
      const clause = termsClauses[idx];
      doc
        .fillColor(TEXT)
        .font('Helvetica')
        .fontSize(10)
        .text(clause, MARGIN + 20, termsY, {
          width: contentWidth - 40,
          lineGap: 3.5,
        });
      termsY += clauseHeights[idx] + clausePadding;

      if (idx < termsClauses.length - 1) {
        doc
          .moveTo(MARGIN + 20, termsY)
          .lineTo(MARGIN + contentWidth - 20, termsY)
          .strokeColor(BORDER)
          .lineWidth(0.75)
          .stroke();
      }
      termsY += clausePadding;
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
