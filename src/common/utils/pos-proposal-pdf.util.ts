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

const MARGIN = 34;
const FOOTER_SPACE = 38;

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
  validUntil?: Date | string | null;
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
    billingCycleLabel?: string | null;
    billingDuration?: string | null;
    planPrice?: number | null;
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

export const POS_TERMS_AND_CONDITIONS = [
  '1. All services will be provided as per the agreed package. Any additional work or services will be charged separately.',
  '2. A 50% advance payment is mandatory to initiate the project. All payments are non-refundable once the work has commenced.',
  '3. Project timelines are subject to the timely submission of required information, content, and approvals by the client.',
  '4. The agency does not guarantee specific results, sales, leads, or business growth.',
] as const;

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
      doc.rect(0, 0, pageWidth, 38).fill(BRAND_DARK);
      doc.rect(0, 35, pageWidth, 3).fill(BRAND_ACCENT);
      doc
        .fillColor('#FFFFFF')
        .font('Helvetica-Bold')
        .fontSize(10)
        .text(safe(data.companyName || 'QB Suite'), MARGIN, 12, { width: 280, lineBreak: false });
      doc
        .fillColor('#CBD5E1')
        .font('Helvetica')
        .fontSize(8)
        .text(
          `COMMERCIAL PROPOSAL  •  ${safe(data.proposalNumber)}`,
          pageWidth - MARGIN - 240,
          13,
          { width: 240, align: 'right', lineBreak: false },
        );
      return 50;
    };

    // Compact Header Banner (76pt)
    doc.rect(0, 0, pageWidth, 76).fill(BRAND_DARK);
    doc.rect(0, 73, pageWidth, 3).fill(BRAND_ACCENT);

    const logoResult = drawPdfHeaderLogo(doc, { x: MARGIN, y: 15, maxWidth: 38, maxHeight: 38 });
    const titleX = logoResult.rendered ? logoResult.textStartX : MARGIN;

    doc
      .fillColor('#FFFFFF')
      .font('Helvetica-Bold')
      .fontSize(14)
      .text(safe(data.companyName || 'QB Suite'), titleX, 16, { width: 300 });

    const contactLine = [data.companyPhone, data.companyEmail].filter(Boolean).join(' • ');
    if (contactLine) {
      doc
        .fillColor('#CBD5E1')
        .font('Helvetica')
        .fontSize(8)
        .text(safe(contactLine), titleX, 34, { width: 300 });
    }
    if (data.companyAddress) {
      doc
        .fillColor('#94A3B8')
        .font('Helvetica')
        .fontSize(7.5)
        .text(safe(data.companyAddress), titleX, 46, { width: 300 });
    }

    // Right header: Proposal badge & status
    doc
      .fillColor('#86EFAC')
      .font('Helvetica-Bold')
      .fontSize(8)
      .text('COMMERCIAL PROPOSAL', pageWidth - MARGIN - 200, 15, {
        width: 200,
        align: 'right',
      });
    doc
      .fillColor('#FFFFFF')
      .font('Helvetica-Bold')
      .fontSize(12.5)
      .text(safe(data.proposalNumber), pageWidth - MARGIN - 200, 28, {
        width: 200,
        align: 'right',
      });
    doc
      .fillColor('#E2E8F0')
      .font('Helvetica')
      .fontSize(8)
      .text(`Date: ${formatDate(data.posDate)}  |  Status: ${data.status}`, pageWidth - MARGIN - 210, 46, {
        width: 210,
        align: 'right',
      });

    let y = 88;

    // Customer & Schedule Cards (compact side-by-side)
    const halfW = (contentWidth - 12) / 2;
    const cardH = 80;

    // Left Card: Prepared For
    doc
      .roundedRect(MARGIN, y, halfW, cardH, 6)
      .fillAndStroke(CARD_BG, BORDER);
    doc
      .fillColor(BRAND_ACCENT)
      .font('Helvetica-Bold')
      .fontSize(7.5)
      .text('PREPARED FOR', MARGIN + 10, y + 8);
    doc
      .fillColor(TEXT)
      .font('Helvetica-Bold')
      .fontSize(10)
      .text(safe(data.customerName || 'Customer'), MARGIN + 10, y + 20, { width: halfW - 20 });
    doc
      .fillColor(TEXT_SECONDARY)
      .font('Helvetica')
      .fontSize(8)
      .text(`Phone: ${safe(data.customerPhone || '—')}`, MARGIN + 10, y + 36, { width: halfW - 20 })
      .text(`Email: ${safe(data.customerEmail || '—')}`, MARGIN + 10, y + 48, { width: halfW - 20 });

    // Right Card: Dates
    const rightX = MARGIN + halfW + 12;
    doc
      .roundedRect(rightX, y, halfW, cardH, 6)
      .fillAndStroke(SOFT_BG, BORDER);
    doc
      .fillColor(BRAND_DARK)
      .font('Helvetica-Bold')
      .fontSize(7.5)
      .text('PROPOSAL & PACKAGE DATES', rightX + 10, y + 8);
    doc
      .fillColor(TEXT_SECONDARY)
      .font('Helvetica')
      .fontSize(8)
      .text(`Proposal Date: ${formatDate(data.posDate)}`, rightX + 10, y + 22, { width: halfW - 20 })
      .text(`Package Start: ${formatDate(data.packageStartDate)}`, rightX + 10, y + 35, { width: halfW - 20 })
      .text(`Package End: ${formatDate(data.packageEndDate)}`, rightX + 10, y + 48, { width: halfW - 20 })
      .text(`Proposal Valid Until: ${formatDate(data.validUntil)}`, rightX + 10, y + 61, { width: halfW - 20 });

    y += cardH + 10;

    // Items Table
    const colPlanW = contentWidth * 0.44;
    const colTypeW = contentWidth * 0.16;
    const colQtyW = contentWidth * 0.08;
    const colUnitW = contentWidth * 0.16;
    const colTotalW = contentWidth * 0.16;

    const drawTableHeader = (topY: number) => {
      doc.rect(MARGIN, topY, contentWidth, 22).fill(BRAND_DARK);
      doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(7.5);
      doc.text('PLAN / ITEM NAME', MARGIN + 8, topY + 7, { width: colPlanW - 12 });
      doc.text('BILLING CYCLE', MARGIN + colPlanW, topY + 7, { width: colTypeW });
      doc.text('QTY', MARGIN + colPlanW + colTypeW, topY + 7, { width: colQtyW, align: 'right' });
      doc.text('UNIT PRICE', MARGIN + colPlanW + colTypeW + colQtyW, topY + 7, {
        width: colUnitW,
        align: 'right',
      });
      doc.text('TOTAL', MARGIN + colPlanW + colTypeW + colQtyW + colUnitW, topY + 7, {
        width: colTotalW - 8,
        align: 'right',
      });
      return topY + 22;
    };

    y = drawTableHeader(y);

    const items = Array.isArray(data.items) ? data.items : [];
    items.forEach((item, idx) => {
      const nameText = safe(item.planName || 'Plan');
      doc.font('Helvetica-Bold').fontSize(8.5);
      const nameHeight = doc.heightOfString(nameText, { width: colPlanW - 12 });
      const cycleText = safe(item.billingCycleLabel || item.planType || 'MONTHLY');
      const cycleDurationText = item.billingDuration ? safe(item.billingDuration) : '';
      doc.font('Helvetica').fontSize(8);
      const cycleHeight =
        doc.heightOfString(cycleText, { width: colTypeW - 4 }) +
        (cycleDurationText ? doc.heightOfString(cycleDurationText, { width: colTypeW - 4 }) + 1 : 0);
      const rowH = Math.max(21, nameHeight + 10, cycleHeight + 10);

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

      doc.fillColor(TEXT).font('Helvetica-Bold').fontSize(8.5);
      doc.text(nameText, MARGIN + 8, y + 6, { width: colPlanW - 12 });

      doc.fillColor(TEXT_SECONDARY).font('Helvetica').fontSize(8);
      doc.text(cycleText, MARGIN + colPlanW, y + 6, { width: colTypeW - 4 });
      if (cycleDurationText) {
        doc.fillColor(TEXT_MUTED).fontSize(7.5).text(cycleDurationText, MARGIN + colPlanW, doc.y + 1, {
          width: colTypeW - 4,
        });
        doc.fillColor(TEXT_SECONDARY).fontSize(8);
      }
      doc.text(String(item.quantity || 1), MARGIN + colPlanW + colTypeW, y + 6, {
        width: colQtyW,
        align: 'right',
      });
      doc.text(formatInr(item.unitPrice), MARGIN + colPlanW + colTypeW + colQtyW, y + 6, {
        width: colUnitW,
        align: 'right',
      });
      doc.fillColor(TEXT).font('Helvetica-Bold').fontSize(8.5);
      doc.text(
        formatInr(item.lineTotal),
        MARGIN + colPlanW + colTypeW + colQtyW + colUnitW,
        y + 6,
        { width: colTotalW - 8, align: 'right' },
      );

      y += rowH;
    });

    y += 10;

    if (y + 84 > pageBottom()) {
      y = addContinuationPage();
    }

    // Compact Totals Box (right aligned)
    const totalsW = 225;
    const totalsX = MARGIN + contentWidth - totalsW;
    doc.roundedRect(totalsX, y, totalsW, 70, 6).fillAndStroke(SOFT_BG, BORDER);

    doc.fillColor(TEXT_SECONDARY).font('Helvetica').fontSize(8);
    doc.text('Subtotal', totalsX + 12, y + 10);
    doc.fillColor(TEXT).font('Helvetica-Bold').text(formatInr(data.subtotal), totalsX + 12, y + 10, {
      width: totalsW - 24,
      align: 'right',
    });

    const discountLabel =
      data.discountType === 'PERCENTAGE'
        ? `Discount (${Number(data.discountValue || 0)}%)`
        : 'Discount (Fixed)';
    doc.fillColor(TEXT_SECONDARY).font('Helvetica').fontSize(8);
    doc.text(discountLabel, totalsX + 12, y + 26);
    doc.fillColor('#DC2626').font('Helvetica-Bold').text(`- ${formatInr(data.discountAmount)}`, totalsX + 12, y + 26, {
      width: totalsW - 24,
      align: 'right',
    });

    doc
      .moveTo(totalsX + 12, y + 42)
      .lineTo(totalsX + totalsW - 12, y + 42)
      .strokeColor(BORDER)
      .stroke();

    doc.fillColor(BRAND_DARK).font('Helvetica-Bold').fontSize(10);
    doc.text('Net Total', totalsX + 12, y + 49);
    doc.fillColor(BRAND_ACCENT).font('Helvetica-Bold').fontSize(10.5);
    doc.text(formatInr(data.netTotal), totalsX + 12, y + 49, {
      width: totalsW - 24,
      align: 'right',
    });

    // Notes (left side beside totals)
    if (data.notes) {
      doc.fillColor(BRAND_DARK).font('Helvetica-Bold').fontSize(8).text('NOTES', MARGIN, y + 4);
      doc
        .fillColor(TEXT_SECONDARY)
        .font('Helvetica')
        .fontSize(8)
        .text(safe(data.notes), MARGIN, y + 16, { width: contentWidth - totalsW - 18 });
    }

    y += 80;

    // SUBSCRIPTION PLAN DETAILS section (only saved plan data, compact layout)
    const detailedItems = items.filter(
      (it) =>
        Boolean(String(it.description || '').trim()) ||
        (Array.isArray(it.features) && it.features.length > 0) ||
        it.userLimit != null ||
        it.leadLimit != null ||
        Boolean(String(it.storageQuota || '').trim()) ||
        Boolean(String(it.duration || '').trim()),
    );

    if (detailedItems.length > 0) {
      if (y + 52 > pageBottom()) {
        y = addContinuationPage();
      }

      doc
        .fillColor(BRAND_DARK)
        .font('Helvetica-Bold')
        .fontSize(9.5)
        .text('SUBSCRIPTION PLAN DETAILS', MARGIN, y);
      doc
        .moveTo(MARGIN, y + 13)
        .lineTo(MARGIN + contentWidth, y + 13)
        .strokeColor(BRAND_ACCENT)
        .lineWidth(1.2)
        .stroke();

      y += 20;

      for (const item of detailedItems) {
        const features = Array.isArray(item.features) ? item.features : [];
        const quotaParts = [
          item.userLimit != null ? `Seat Capacity: ${item.userLimit}` : null,
          item.leadLimit != null ? `Lead Limit: ${Number(item.leadLimit).toLocaleString('en-IN')}` : null,
          item.storageQuota ? `Storage: ${safe(item.storageQuota)}` : null,
        ].filter(Boolean) as string[];

        const descText = item.description ? safe(item.description) : '';
        doc.font('Helvetica').fontSize(8);
        const descHeight = descText
          ? doc.heightOfString(descText, { width: contentWidth - 20 })
          : 0;

        // Use compact 2-column grid for short feature bullets when there are >= 3 features
        const useTwoCols =
          features.length >= 3 && features.every((f) => String(f || '').length <= 44);
        const colFeatureW = (contentWidth - 36) / 2;

        let featuresHeight = 0;
        const featureRowHeights: number[] = [];
        if (useTwoCols) {
          for (let i = 0; i < features.length; i += 2) {
            const leftH = doc.heightOfString(`• ${safe(features[i])}`, { width: colFeatureW });
            const rightH =
              i + 1 < features.length
                ? doc.heightOfString(`• ${safe(features[i + 1])}`, { width: colFeatureW })
                : 0;
            const rowH = Math.max(leftH, rightH) + 2;
            featureRowHeights.push(rowH);
            featuresHeight += rowH;
          }
        } else {
          for (const feat of features) {
            const h = doc.heightOfString(`• ${safe(feat)}`, { width: contentWidth - 26 }) + 2;
            featureRowHeights.push(h);
            featuresHeight += h;
          }
        }

        const cardHeight =
          22 + // header bar
          14 + // Plan Type / Duration line
          (descHeight > 0 ? descHeight + 5 : 0) +
          (quotaParts.length > 0 ? 13 : 0) +
          (features.length > 0 ? 13 + featuresHeight : 0) +
          8;

        if (y + cardHeight > pageBottom()) {
          y = addContinuationPage();
        }

        doc
          .roundedRect(MARGIN, y, contentWidth, cardHeight, 6)
          .fillAndStroke('#FFFFFF', BORDER);
        doc
          .rect(MARGIN, y, contentWidth, 21)
          .fill(SOFT_BG);

        const headingText = item.planCode
          ? `${safe(item.planName)} (${safe(item.planCode)})`
          : safe(item.planName);
        doc
          .fillColor(BRAND_DARK)
          .font('Helvetica-Bold')
          .fontSize(9)
          .text(headingText, MARGIN + 10, y + 6, { width: contentWidth - 190 });

        doc
          .fillColor(BRAND_ACCENT)
          .font('Helvetica-Bold')
          .fontSize(8.5)
          .text(
            `${item.quantity} x ${formatInr(item.unitPrice)} = ${formatInr(item.lineTotal)}`,
            MARGIN + contentWidth - 180,
            y + 6,
            { width: 170, align: 'right' },
          );

        let innerY = y + 26;

        const metaLine = [
          `Billing Cycle: ${safe(item.billingCycleLabel || item.planType || 'MONTHLY')}`,
          item.billingDuration ? `Duration: ${safe(item.billingDuration)}` : null,
          `Plan Price: ${formatInr(item.planPrice != null ? item.planPrice : item.unitPrice)}`,
          item.duration ? `Validity: ${safe(item.duration)}` : null,
        ]
          .filter(Boolean)
          .join('   |   ');
        doc
          .fillColor(TEXT_MUTED)
          .font('Helvetica-Bold')
          .fontSize(7.5)
          .text(metaLine, MARGIN + 10, innerY, { width: contentWidth - 20 });
        innerY += 12;

        if (descText) {
          doc
            .fillColor(TEXT_SECONDARY)
            .font('Helvetica')
            .fontSize(8)
            .text(descText, MARGIN + 10, innerY, { width: contentWidth - 20 });
          innerY += descHeight + 5;
        }

        if (quotaParts.length > 0) {
          doc
            .fillColor(BRAND_DARK)
            .font('Helvetica-Bold')
            .fontSize(7.5)
            .text(`QUOTAS & LIMITS: ${quotaParts.join('  •  ')}`, MARGIN + 10, innerY, {
              width: contentWidth - 20,
            });
          innerY += 13;
        }

        if (features.length > 0) {
          doc
            .fillColor(BRAND_DARK)
            .font('Helvetica-Bold')
            .fontSize(8)
            .text('Features & Inclusions:', MARGIN + 10, innerY);
          innerY += 12;

          doc.fillColor(TEXT).font('Helvetica').fontSize(8);
          if (useTwoCols) {
            let rowIdx = 0;
            for (let i = 0; i < features.length; i += 2) {
              doc.text(`• ${safe(features[i])}`, MARGIN + 14, innerY, { width: colFeatureW });
              if (i + 1 < features.length) {
                doc.text(`• ${safe(features[i + 1])}`, MARGIN + 22 + colFeatureW, innerY, {
                  width: colFeatureW,
                });
              }
              innerY += featureRowHeights[rowIdx++];
            }
          } else {
            for (let i = 0; i < features.length; i++) {
              doc.text(`• ${safe(features[i])}`, MARGIN + 14, innerY, { width: contentWidth - 26 });
              innerY += featureRowHeights[i];
            }
          }
        }

        y += cardHeight + 8;
      }
    }

    // TERMS & CONDITIONS section (on the same A4 page below Subscription Plan Details)
    doc.font('Helvetica').fontSize(7.8);
    const clauseHeights = POS_TERMS_AND_CONDITIONS.map((clause) =>
      doc.heightOfString(clause, { width: contentWidth - 24, lineGap: 1.5 }),
    );
    const termsBoxHeight =
      14 + clauseHeights.reduce((sum, h) => sum + h + 4.5, 0);

    if (y + 20 + termsBoxHeight > pageBottom()) {
      y = addContinuationPage();
    }

    doc
      .fillColor(BRAND_DARK)
      .font('Helvetica-Bold')
      .fontSize(9.5)
      .text('TERMS & CONDITIONS', MARGIN, y);
    doc
      .moveTo(MARGIN, y + 13)
      .lineTo(MARGIN + contentWidth, y + 13)
      .strokeColor(BRAND_ACCENT)
      .lineWidth(1.2)
      .stroke();

    y += 19;

    doc
      .roundedRect(MARGIN, y, contentWidth, termsBoxHeight, 6)
      .fillAndStroke(CARD_BG, BORDER);

    let termsY = y + 9;
    for (let idx = 0; idx < POS_TERMS_AND_CONDITIONS.length; idx++) {
      doc
        .fillColor(TEXT_SECONDARY)
        .font('Helvetica')
        .fontSize(7.8)
        .text(POS_TERMS_AND_CONDITIONS[idx], MARGIN + 12, termsY, {
          width: contentWidth - 24,
          lineGap: 1.5,
        });
      termsY += clauseHeights[idx] + 4.5;
    }

    // Page numbering footer across all pages
    const range = doc.bufferedPageRange();
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(range.start + i);
      const prevBottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      const footerY = doc.page.height - 24;
      doc
        .moveTo(MARGIN, footerY - 6)
        .lineTo(pageWidth - MARGIN, footerY - 6)
        .strokeColor(BORDER)
        .lineWidth(0.5)
        .stroke();
      doc
        .fillColor(TEXT_MUTED)
        .font('Helvetica')
        .fontSize(7.5)
        .text(
          `${safe(data.companyName || 'QUIK BOOM MARKETING AGENCY')} • Proposal ${safe(data.proposalNumber)}`,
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
