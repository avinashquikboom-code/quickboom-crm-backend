import PDFDocument = require('pdfkit');
import { drawPdfHeaderLogo, getFullLogoBuffer } from './report-branding.util';

const BRAND_DARK = '#163A2E';
const BRAND_GREEN = '#22C55E'; // same green as the POS screen
const BRAND_BRIGHT = '#22C55E';
const SOFT_BG = '#F0FDF4';
const CARD_BG = '#F8FAFC';
const BORDER = '#D1E7DD';
const BORDER_LIGHT = '#E2E8F0';
const TEXT = '#0F172A';
const TEXT_SECONDARY = '#475569';
const TEXT_MUTED = '#64748B';

const MARGIN = 34;

const safe = (value: unknown): string =>
  String(value ?? '').replace(/₹\s*/g, 'INR ');

const displayOrDash = (value: unknown): string => {
  const s = safe(value).trim();
  if (!s || s.toLowerCase() === 'null' || s.toLowerCase() === 'undefined') {
    return '-';
  }
  return s;
};

const isSyntheticLocalEmail = (email?: string | null): boolean => {
  if (!email) return true;
  const lower = String(email).trim().toLowerCase();
  return (
    !lower ||
    lower.endsWith('@pos.quikboom.local') ||
    lower.endsWith('@quikboom.local') ||
    lower.endsWith('.local')
  );
};

function formatInr(amount: number): string {
  const num = Number(amount || 0);
  return `INR ${num.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatDate(value?: Date | string | null): string {
  if (!value) return '-';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '-';
  return d.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

function formatStorage(
  limit?: number | string | null,
  quota?: string | null,
): string | null {
  if (quota && String(quota).trim()) return String(quota).trim();
  if (limit === null || limit === undefined || limit === '') return null;
  const n = Number(limit);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n >= 1024 * 1024 * 1024) {
    return `${(n / (1024 * 1024 * 1024)).toFixed(1).replace(/\.0$/, '')} GB Storage`;
  }
  if (n >= 1024 * 1024) {
    return `${Math.round(n / (1024 * 1024))} MB Storage`;
  }
  return `${n} GB Storage`;
}

export interface PosProposalTermSection {
  title: string;
  text: string;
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
  customerAddress?: string | null;
  telecallerName?: string | null;
  subtotal: number;
  discountType: string;
  discountValue: number;
  discountAmount: number;
  taxableAmount?: number;
  gstAmount?: number;
  cgstAmount?: number;
  sgstAmount?: number;
  igstAmount?: number;
  extraCharges?: number;
  netTotal: number;
  notes?: string | null;
  companyName: string;
  companyPhone?: string | null;
  companyEmail?: string | null;
  companyAddress?: string | null;
  companyWebsite?: string | null;
  termsSections?: PosProposalTermSection[] | null;
  items: Array<{
    planName: string;
    planCode?: string | null;
    planType?: string | null;
    billingCycleLabel?: string | null;
    billingDuration?: string | null;
    duration?: string | null;
    quantity: number;
    unitPrice: number;
    planPrice?: number | null;
    discountAmount?: number | null;
    taxRate?: number | null;
    taxAmount?: number | null;
    lineTotal: number;
    description?: string | null;
    features?: string[];
    userLimit?: number | null;
    leadLimit?: number | null;
    storageLimit?: number | string | null;
    storageQuota?: string | null;
  }>;
}

export const DEFAULT_POS_TERMS_SECTIONS: PosProposalTermSection[] = [
  {
    title: 'Payment Terms',
    text: 'All charges are payable in Indian Rupees (INR). Invoices must be settled prior to service activation or within the agreed credit period.',
  },
  {
    title: 'Advance Payment',
    text: 'Service onboarding, campaign setup, and subscription provisioning commence upon receipt of the required advance payment.',
  },
  {
    title: 'Validity',
    text: 'This commercial proposal and its quoted pricing remain valid until the validity date stated above, unless accepted earlier.',
  },
  {
    title: 'Service Conditions',
    text: 'Applicable GST/taxes are charged as per prevailing statutory rates. Third-party ad spend, domain, or API fees are billed separately unless explicitly included.',
  },
];

export async function generatePosProposalPdfBuffer(
  data: PosProposalPdfInput,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margin: MARGIN,
      bufferPages: true,
      info: {
        Title: `Proposal ${safe(data.proposalNumber)}`,
        Author: safe(data.companyName || 'QB Suite'),
        Subject: `Proposal for ${safe(data.customerName)}`,
      },
    });

    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', (err: Error) => reject(err));

    const pageWidth = doc.page.width;
    const pageHeight = doc.page.height;
    const contentWidth = pageWidth - MARGIN * 2;
    const pageBottom = () => pageHeight - MARGIN;

    // 1. HEADER (same layout as the invoice: logo and company left, title right)
    const fullLogo = getFullLogoBuffer();
    const drawPageHeader = (isContinuation = false) => {
      const top = isContinuation ? 20 : 34;
      const logo = drawPdfHeaderLogo(doc, {
        x: MARGIN,
        y: top,
        maxWidth: isContinuation ? 70 : 148,
        maxHeight: isContinuation ? 28 : 46,
        customLogoBuffer: fullLogo,
      });

      const rightW = 230;
      const rightX = pageWidth - MARGIN - rightW;
      const rightText = (text: string, ty: number, size: number, color: string, bold = false) =>
        doc
          .fillColor(color)
          .font(bold ? 'Helvetica-Bold' : 'Helvetica')
          .fontSize(size)
          .text(text, rightX, ty, { width: rightW, align: 'right' });

      let bottom: number;
      if (isContinuation) {
        rightText('PROPOSAL', top, 13, TEXT, true);
        rightText(`${safe(data.proposalNumber)}  |  Date: ${formatDate(data.posDate)}`, top + 17, 8, TEXT_MUTED);
        bottom = top + 34;
      } else {
        const companyW = 270;
        let curY = logo.rendered ? top + 52 : top;
        const name = safe(data.companyName || 'QB Suite');
        doc.font('Helvetica-Bold').fontSize(9.5);
        const nameH = doc.heightOfString(name, { width: companyW });
        doc.fillColor(TEXT).text(name, MARGIN, curY, { width: companyW });
        curY += nameH + 4;
        if (data.companyAddress) {
          const address = safe(data.companyAddress);
          doc.font('Helvetica').fontSize(8);
          const addressH = doc.heightOfString(address, { width: companyW, lineGap: 1.5 });
          doc.fillColor(TEXT_MUTED).text(address, MARGIN, curY, { width: companyW, lineGap: 1.5 });
          curY += addressH;
        }

        rightText('PROPOSAL', top, 20, TEXT, true);
        rightText(`Proposal Number: ${safe(data.proposalNumber)}`, top + 26, 10, BRAND_GREEN, true);
        rightText(`Status: ${String(data.status || 'DRAFT').toUpperCase()}`, top + 42, 8.5, TEXT_MUTED);
        rightText(`Date: ${formatDate(data.posDate)}`, top + 56, 8.5, TEXT_MUTED);
        bottom = Math.max(curY, top + 68) + 10;
      }

      doc.moveTo(MARGIN, bottom).lineTo(pageWidth - MARGIN, bottom).strokeColor(BORDER_LIGHT).lineWidth(1).stroke();
      return bottom + 12;
    };

    const addContinuationPage = () => {
      doc.addPage();
      return drawPageHeader(true);
    };

    let y = drawPageHeader(false);

    // 2. CUSTOMER & PROPOSAL DETAILS (Two-column layout)
    const gap = 12;
    const colW = (contentWidth - gap) / 2;
    const leftX = MARGIN;
    const rightX = MARGIN + colW + gap;

    const cleanEmail = isSyntheticLocalEmail(data.customerEmail)
      ? '-'
      : displayOrDash(data.customerEmail);
    const custName = displayOrDash(data.customerName);
    const custPhone = displayOrDash(data.customerPhone);
    const custAddress = displayOrDash(data.customerAddress);

    const customerRows: Array<{ label: string; value: string }> = [
      { label: 'Name', value: custName },
      { label: 'Phone', value: custPhone },
      { label: 'Email', value: cleanEmail },
      { label: 'Address', value: custAddress },
    ];

    const validityDate = data.validUntil || data.packageEndDate;
    const proposalRows: Array<{ label: string; value: string }> = [
      { label: 'Proposal No.', value: displayOrDash(data.proposalNumber) },
      { label: 'Proposal Date', value: formatDate(data.posDate) },
      { label: 'Validity Date', value: formatDate(validityDate) },
      { label: 'Status', value: displayOrDash(String(data.status || 'DRAFT').toUpperCase()) },
    ];
    if (data.telecallerName && String(data.telecallerName).trim()) {
      proposalRows.push({
        label: 'Telecaller',
        value: safe(String(data.telecallerName).trim()),
      });
    }

    const labelW = 68;
    const valW = colW - labelW - 22;

    const measureCardHeight = (rows: Array<{ label: string; value: string }>) => {
      doc.font('Helvetica').fontSize(8.2);
      let h = 26;
      for (const r of rows) {
        const vh = doc.heightOfString(r.value, { width: valW, lineGap: 1.2 });
        h += Math.max(12, vh) + 4;
      }
      return h + 6;
    };

    const cardH = Math.max(
      measureCardHeight(customerRows),
      measureCardHeight(proposalRows),
    );

    // Draw Left & Right Detail Cards
    const drawDetailCard = (
      x: number,
      title: string,
      rows: Array<{ label: string; value: string }>,
    ) => {
      // Clip the header band to the card outline so its corners stay rounded,
      // then stroke the border last so the band cannot paint over it.
      doc.roundedRect(x, y, colW, cardH, 6).fill(CARD_BG);
      doc.save();
      doc.roundedRect(x, y, colW, cardH, 6).clip();
      doc.rect(x, y, colW, 20).fill(SOFT_BG);
      doc.restore();
      doc.roundedRect(x, y, colW, cardH, 6).lineWidth(1).stroke(BORDER);
      doc
        .fillColor(BRAND_DARK)
        .font('Helvetica-Bold')
        .fontSize(8)
        .text(title, x + 10, y + 6, { width: colW - 20 });

      let ry = y + 26;
      for (const r of rows) {
        doc
          .fillColor(TEXT_MUTED)
          .font('Helvetica-Bold')
          .fontSize(7.8)
          .text(`${r.label}:`, x + 10, ry, { width: labelW });

        doc
          .fillColor(TEXT)
          .font('Helvetica')
          .fontSize(8.2)
          .text(r.value, x + 10 + labelW + 4, ry, {
            width: valW,
            lineGap: 1.2,
          });

        const vh = doc.heightOfString(r.value, { width: valW, lineGap: 1.2 });
        ry += Math.max(12, vh) + 4;
      }
    };

    drawDetailCard(leftX, 'CUSTOMER DETAILS', customerRows);
    drawDetailCard(rightX, 'PROPOSAL DETAILS', proposalRows);

    y += cardH + 14;

    // 3. ITEMS TABLE (8 Columns)
    // Sr. No. | Plan/Item Name | Quantity | Billing Cycle | Unit Price | Discount | GST | Total
    const cols = [
      { key: 'sr', label: 'Sr. No.', width: 36, align: 'center' as const },
      { key: 'name', label: 'Plan / Item Name', width: 137, align: 'left' as const },
      { key: 'qty', label: 'Qty', width: 30, align: 'center' as const },
      { key: 'cycle', label: 'Billing Cycle', width: 62, align: 'center' as const },
      { key: 'price', label: 'Unit Price', width: 66, align: 'right' as const },
      { key: 'disc', label: 'Discount', width: 58, align: 'right' as const },
      { key: 'gst', label: 'GST', width: 62, align: 'right' as const },
      { key: 'total', label: 'Total', width: 76.28, align: 'right' as const },
    ];

    const drawTableHeader = (startY: number) => {
      const thH = 22;
      doc.rect(MARGIN, startY, contentWidth, thH).fill(BRAND_GREEN);
      let cx = MARGIN;
      doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(7.4);
      for (const col of cols) {
        doc.text(col.label, cx + 4, startY + 7, {
          width: col.width - 8,
          align: col.align,
        });
        cx += col.width;
      }
      return startY + thH;
    };

    y = drawTableHeader(y);

    const items = Array.isArray(data.items) ? data.items : [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const itemName = item.planCode
        ? `${safe(item.planName)} (${safe(item.planCode)})`
        : safe(item.planName || '-');
      const cycleLabel = safe(
        item.billingCycleLabel || item.planType || 'MONTHLY',
      );
      const itemDiscount = Number(item.discountAmount || 0);
      const itemTax = Number(item.taxAmount || 0);
      const itemTaxPct = Number(item.taxRate || 0);
      const gstText =
        itemTax > 0
          ? itemTaxPct > 0
            ? `${itemTaxPct}%\n${formatInr(itemTax)}`
            : formatInr(itemTax)
          : '-';
      const discText = itemDiscount > 0 ? formatInr(itemDiscount) : '-';

      doc.font('Helvetica-Bold').fontSize(8);
      const nameH = doc.heightOfString(itemName, {
        width: cols[1].width - 8,
        lineGap: 1.2,
      });
      doc.font('Helvetica').fontSize(7.5);
      const gstH = doc.heightOfString(gstText, {
        width: cols[6].width - 8,
        lineGap: 1,
      });
      const rowH = Math.max(22, nameH + 10, gstH + 8);

      if (y + rowH > pageBottom()) {
        y = addContinuationPage();
        y = drawTableHeader(y);
      }

      const rowBg = i % 2 === 0 ? '#FFFFFF' : CARD_BG;
      doc
        .rect(MARGIN, y, contentWidth, rowH)
        .fillAndStroke(rowBg, BORDER_LIGHT);

      let cx = MARGIN;
      const cellY = y + 6;

      // Sr. No.
      doc
        .fillColor(TEXT_MUTED)
        .font('Helvetica')
        .fontSize(8)
        .text(String(i + 1), cx + 4, cellY, {
          width: cols[0].width - 8,
          align: 'center',
        });
      cx += cols[0].width;

      // Plan / Item Name
      doc
        .fillColor(TEXT)
        .font('Helvetica-Bold')
        .fontSize(8)
        .text(itemName, cx + 4, cellY, {
          width: cols[1].width - 8,
          lineGap: 1.2,
        });
      cx += cols[1].width;

      // Qty
      doc
        .fillColor(TEXT)
        .font('Helvetica')
        .fontSize(8)
        .text(String(item.quantity ?? 1), cx + 4, cellY, {
          width: cols[2].width - 8,
          align: 'center',
        });
      cx += cols[2].width;

      // Billing Cycle
      doc
        .fillColor(TEXT_SECONDARY)
        .font('Helvetica')
        .fontSize(7.6)
        .text(cycleLabel, cx + 4, cellY, {
          width: cols[3].width - 8,
          align: 'center',
        });
      cx += cols[3].width;

      // Unit Price
      doc
        .fillColor(TEXT)
        .font('Helvetica')
        .fontSize(7.8)
        .text(formatInr(item.unitPrice), cx + 4, cellY, {
          width: cols[4].width - 8,
          align: 'right',
        });
      cx += cols[4].width;

      // Discount
      doc
        .fillColor(itemDiscount > 0 ? '#B91C1C' : TEXT_MUTED)
        .font('Helvetica')
        .fontSize(7.6)
        .text(discText, cx + 4, cellY, {
          width: cols[5].width - 8,
          align: 'right',
        });
      cx += cols[5].width;

      // GST
      doc
        .fillColor(TEXT_SECONDARY)
        .font('Helvetica')
        .fontSize(7.4)
        .text(gstText, cx + 4, y + 5, {
          width: cols[6].width - 8,
          align: 'right',
          lineGap: 1,
        });
      cx += cols[6].width;

      // Total
      doc
        .fillColor(BRAND_DARK)
        .font('Helvetica-Bold')
        .fontSize(8)
        .text(formatInr(item.lineTotal), cx + 4, cellY, {
          width: cols[7].width - 8,
          align: 'right',
        });

      y += rowH;
    }

    y += 14;

    // 4. PRICING SUMMARY
    const subtotalVal = Number(data.subtotal || 0);
    const discountAmt = Number(data.discountAmount || 0);
    const taxableAmt =
      data.taxableAmount != null
        ? Number(data.taxableAmount)
        : Math.max(0, subtotalVal - discountAmt);
    const cgstAmt = Number(data.cgstAmount || 0);
    const sgstAmt = Number(data.sgstAmount || 0);
    const igstAmt = Number(data.igstAmount || 0);
    const totalGst = Number(data.gstAmount ?? cgstAmt + sgstAmt + igstAmt);
    const extraCharges = Number(data.extraCharges || 0);
    const netTotal = Number(data.netTotal || 0);

    const isPct = String(data.discountType || '').toUpperCase() === 'PERCENTAGE';
    const discountLabel =
      discountAmt > 0
        ? isPct && Number(data.discountValue || 0) > 0
          ? `Discount (${Number(data.discountValue)}%)`
          : 'Discount (Fixed)'
        : 'Discount';

    const summaryRows: Array<{ label: string; value: string; color?: string }> = [
      { label: 'Subtotal', value: formatInr(subtotalVal) },
      {
        label: discountLabel,
        value: discountAmt > 0 ? `- ${formatInr(discountAmt)}` : formatInr(0),
        color: discountAmt > 0 ? '#B91C1C' : TEXT_MUTED,
      },
      { label: 'Taxable Amount', value: formatInr(taxableAmt) },
    ];

    if (totalGst > 0) {
      if (igstAmt > 0) {
        summaryRows.push({ label: 'IGST', value: formatInr(igstAmt) });
      } else if (cgstAmt > 0 || sgstAmt > 0) {
        summaryRows.push({ label: 'CGST', value: formatInr(cgstAmt) });
        summaryRows.push({ label: 'SGST', value: formatInr(sgstAmt) });
      } else {
        summaryRows.push({ label: 'GST', value: formatInr(totalGst) });
      }
    }

    if (extraCharges > 0) {
      summaryRows.push({ label: 'Extra Charges', value: formatInr(extraCharges) });
    }

    const summaryBoxW = 240;
    const summaryBoxX = MARGIN + contentWidth - summaryBoxW;
    const summaryBodyH = summaryRows.length * 16 + 10;
    const netBarH = 26;
    const totalSummaryH = summaryBodyH + netBarH;

    const notesText = data.notes ? safe(data.notes).trim() : '';
    const notesBoxW = contentWidth - summaryBoxW - 14;
    let notesH = 0;
    if (notesText) {
      doc.font('Helvetica').fontSize(8);
      notesH =
        24 +
        doc.heightOfString(notesText, { width: notesBoxW - 20, lineGap: 1.4 }) +
        10;
    }

    const neededSummaryH = Math.max(totalSummaryH, notesH);
    if (y + neededSummaryH > pageBottom()) {
      y = addContinuationPage();
    }

    if (notesText) {
      doc
        .roundedRect(MARGIN, y, notesBoxW, notesH, 6)
        .fillAndStroke(CARD_BG, BORDER);
      doc
        .fillColor(BRAND_DARK)
        .font('Helvetica-Bold')
        .fontSize(8)
        .text('NOTES', MARGIN + 10, y + 8);
      doc
        .fillColor(TEXT_SECONDARY)
        .font('Helvetica')
        .fontSize(8)
        .text(notesText, MARGIN + 10, y + 22, {
          width: notesBoxW - 20,
          lineGap: 1.4,
        });
    }

    doc
      .roundedRect(summaryBoxX, y, summaryBoxW, totalSummaryH, 6)
      .fillAndStroke('#FFFFFF', BORDER);

    let sy = y + 8;
    for (const row of summaryRows) {
      doc
        .fillColor(TEXT_SECONDARY)
        .font('Helvetica')
        .fontSize(8.2)
        .text(row.label, summaryBoxX + 12, sy, { width: 120 });
      doc
        .fillColor(row.color || TEXT)
        .font('Helvetica-Bold')
        .fontSize(8.2)
        .text(row.value, summaryBoxX + 120, sy, {
          width: summaryBoxW - 132,
          align: 'right',
        });
      sy += 16;
    }

    const netY = y + summaryBodyH;
    doc.rect(summaryBoxX, netY, summaryBoxW, netBarH).fill(BRAND_GREEN);
    doc
      .fillColor('#FFFFFF')
      .font('Helvetica-Bold')
      .fontSize(9.5)
      .text('NET TOTAL', summaryBoxX + 12, netY + 8, { width: 95 });
    doc
      .fillColor('#FFFFFF')
      .font('Helvetica-Bold')
      .fontSize(10.5)
      .text(formatInr(netTotal), summaryBoxX + 105, netY + 7, {
        width: summaryBoxW - 117,
        align: 'right',
      });

    y += neededSummaryH + 16;

    // 5. WHAT'S INCLUDED (one block per plan; hidden when no item has features)
    const includedItems = items
      .map((item) => ({
        item,
        features: Array.isArray(item.features)
          ? item.features.map((f) => safe(f).trim()).filter(Boolean)
          : [],
      }))
      .filter((entry) => entry.features.length > 0);

    const boxPad = 12;
    const colGap = 16;
    const bulletW = 10;
    const featColW = (contentWidth - boxPad * 2 - colGap) / 2;
    const featTextW = featColW - bulletW;
    let sectionTitleDrawn = false;

    for (const { item, features } of includedItems) {
      const planTitle = item.planCode
        ? `${safe(item.planName)} (${safe(item.planCode)})`
        : safe(item.planName);
      const descText = item.description ? safe(item.description).trim() : '';
      const quotaText = [
        item.userLimit != null ? `${item.userLimit} Users` : null,
        item.leadLimit != null ? `${item.leadLimit} Leads` : null,
        formatStorage(item.storageLimit),
      ]
        .filter(Boolean)
        .join('  |  ');

      doc.font('Helvetica').fontSize(8);
      const descH = descText
        ? doc.heightOfString(descText, { width: contentWidth - boxPad * 2, lineGap: 1.3 }) + 6
        : 0;
      const quotaH = quotaText ? 14 : 0;
      const rows: Array<{ cells: string[]; height: number }> = [];
      for (let fi = 0; fi < features.length; fi += 2) {
        const cells = features.slice(fi, fi + 2);
        const height =
          Math.max(...cells.map((c) => doc.heightOfString(c, { width: featTextW, lineGap: 1.2 }))) + 4;
        rows.push({ cells, height });
      }

      // Each pass draws as many rows as fit on the page, so long lists never clip.
      let next = 0;
      while (next < rows.length) {
        const first = next === 0;
        const headH = 22 + (first ? descH + quotaH : 0) + 6;
        const titleH = sectionTitleDrawn ? 0 : 20;
        if (y + titleH + headH + rows[next].height + 8 > pageBottom()) {
          y = addContinuationPage();
        }

        if (!sectionTitleDrawn) {
          doc
            .fillColor(BRAND_DARK)
            .font('Helvetica-Bold')
            .fontSize(9.5)
            .text("WHAT'S INCLUDED", MARGIN, y);
          doc
            .moveTo(MARGIN, y + 13)
            .lineTo(MARGIN + contentWidth, y + 13)
            .strokeColor(BRAND_BRIGHT)
            .lineWidth(1.2)
            .stroke();
          y += 20;
          sectionTitleDrawn = true;
        }

        let end = next;
        let rowsH = 0;
        while (end < rows.length && y + headH + rowsH + rows[end].height + 8 <= pageBottom()) {
          rowsH += rows[end].height;
          end += 1;
        }
        // A single row taller than a page is still drawn rather than looping forever.
        if (end === next) rowsH = rows[end++].height;

        const boxH = headH + rowsH + 6;
        doc.roundedRect(MARGIN, y, contentWidth, boxH, 6).lineWidth(1).fillAndStroke(SOFT_BG, BORDER);
        doc
          .fillColor(BRAND_DARK)
          .font('Helvetica-Bold')
          .fontSize(8.8)
          .text(first ? planTitle : `${planTitle} (continued)`, MARGIN + boxPad, y + 8, {
            width: contentWidth - boxPad * 2,
            height: 11,
            ellipsis: true,
          });

        let innerY = y + 24;
        if (first && descText) {
          doc
            .fillColor(TEXT_SECONDARY)
            .font('Helvetica')
            .fontSize(8)
            .text(descText, MARGIN + boxPad, innerY, {
              width: contentWidth - boxPad * 2,
              lineGap: 1.3,
            });
          innerY += descH;
        }
        if (first && quotaText) {
          doc
            .fillColor(BRAND_DARK)
            .font('Helvetica-Bold')
            .fontSize(7.6)
            .text(`Quotas: ${quotaText}`, MARGIN + boxPad, innerY, { width: contentWidth - boxPad * 2 });
          innerY += quotaH;
        }

        for (; next < end; next += 1) {
          rows[next].cells.forEach((cell, col) => {
            const x = MARGIN + boxPad + col * (featColW + colGap);
            doc.circle(x + 2.5, innerY + 3.6, 1.8).fill(BRAND_GREEN);
            doc
              .fillColor(TEXT)
              .font('Helvetica')
              .fontSize(8)
              .text(cell, x + bulletW, innerY, { width: featTextW, lineGap: 1.2 });
          });
          innerY += rows[next].height;
        }

        y += boxH + 8;
      }
    }
    if (sectionTitleDrawn) y += 6;

    // 6. TERMS & CONDITIONS (Hide empty sections)
    const rawTerms =
      data.termsSections !== undefined ? data.termsSections : DEFAULT_POS_TERMS_SECTIONS;
    const activeTerms = (rawTerms || []).filter(
      (t) => t && String(t.text || '').trim().length > 0,
    );

    if (activeTerms.length > 0) {
      doc.font('Helvetica').fontSize(7.8);
      const termHeights = activeTerms.map((t) => {
        const line = t.title ? `${safe(t.title)}: ${safe(t.text)}` : safe(t.text);
        return doc.heightOfString(line, { width: contentWidth - 24, lineGap: 1.4 });
      });
      const termsBoxH =
        14 + termHeights.reduce((sum, h) => sum + h + 5, 0);

      if (y + 24 + termsBoxH > pageBottom()) {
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
        .strokeColor(BRAND_BRIGHT)
        .lineWidth(1.2)
        .stroke();

      y += 19;

      doc
        .roundedRect(MARGIN, y, contentWidth, termsBoxH, 6)
        .fillAndStroke(CARD_BG, BORDER);

      let ty = y + 9;
      for (let idx = 0; idx < activeTerms.length; idx++) {
        const t = activeTerms[idx];
        const line = t.title ? `${safe(t.title)}: ${safe(t.text)}` : safe(t.text);
        doc
          .fillColor(TEXT_SECONDARY)
          .font('Helvetica')
          .fontSize(7.8)
          .text(line, MARGIN + 12, ty, {
            width: contentWidth - 24,
            lineGap: 1.4,
          });
        ty += termHeights[idx] + 5;
      }
    }

    doc.end();
  });
}
