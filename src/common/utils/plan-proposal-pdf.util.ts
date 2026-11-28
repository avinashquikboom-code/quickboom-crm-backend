import PDFDocument = require('pdfkit');
import { drawPdfHeaderLogo } from './report-branding.util';
import type { ProposalDocument } from './plan-proposal-document.util';

const BRAND_DARK = '#163A2E';
const BRAND_ACCENT = '#20C466';
const SOFT_BG = '#F0F7F4';
const CARD_BG = '#F8FAFC';
const BORDER = '#DCE5E1';
const TEXT = '#0F172A';
const TEXT_SECONDARY = '#475569';
const TEXT_MUTED = '#64748B';

const MARGIN = 40;
const FOOTER_SPACE = 56;
const HEADER_HEIGHT = 108;

/** Built-in PDF fonts have no rupee glyph. */
const safe = (value: string) => value.replace(/₹\s*/g, 'INR ');

function formatDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  });
}

export async function generatePlanProposalPdfBuffer(data: ProposalDocument): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      bufferPages: true,
      margins: { top: MARGIN, left: MARGIN, right: MARGIN, bottom: FOOTER_SPACE },
      // Fixed metadata: the same saved proposal always renders the same file.
      info: {
        Title: `${data.proposalNo} - ${data.planName}`,
        Author: data.companyName,
        CreationDate: new Date(data.proposalDate),
      },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const pageWidth = doc.page.width;
    const width = pageWidth - MARGIN * 2;
    const bottom = () => doc.page.height - FOOTER_SPACE;
    const money = (amount: number) =>
      `${data.currency} ${Number(amount || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
    const per = data.billingCycle === 'YEARLY' ? 'year' : 'month';
    const cycleLabel = data.billingCycle === 'YEARLY' ? 'Yearly' : 'Monthly';

    const font = (bold: boolean, size: number, color: string) =>
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).fillColor(color);

    const textHeight = (text: string, w: number, size: number, bold = false) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size);
      return doc.heightOfString(text, { width: w });
    };

    const ensureSpace = (height: number) => {
      if (doc.y + height > bottom()) {
        doc.addPage();
        doc.y = MARGIN;
      }
    };

    const sectionTitle = (title: string, keepWithNext = 36) => {
      ensureSpace(24 + keepWithNext);
      const y = doc.y;
      doc.rect(MARGIN, y, 3, 13).fill(BRAND_ACCENT);
      font(true, 11, BRAND_DARK).text(title.toUpperCase(), MARGIN + 10, y + 2, { width: width - 10 });
      doc.y = y + 22;
    };

    /** Flowing text: PDFKit wraps it and continues onto the next page when needed. */
    const paragraph = (text: string, size = 10, color = TEXT_SECONDARY) => {
      ensureSpace(size * 2.5);
      font(false, size, color).text(safe(text), MARGIN, doc.y, { width, lineGap: 2 });
      doc.y += 14;
    };

    // ── Header ────────────────────────────────────────────────────────────────
    doc.rect(0, 0, pageWidth, HEADER_HEIGHT).fill(BRAND_DARK);
    doc.rect(0, HEADER_HEIGHT, pageWidth, 4).fill(BRAND_ACCENT);

    doc.roundedRect(MARGIN, 26, 56, 56, 10).fill('#FFFFFF');
    drawPdfHeaderLogo(doc, { x: MARGIN + 6, y: 32, maxWidth: 44, maxHeight: 44 });

    const rightWidth = 160;
    const rightX = pageWidth - MARGIN - rightWidth;
    const titleX = MARGIN + 70;
    const titleWidth = rightX - titleX - 14;
    font(true, 16, '#FFFFFF').text(safe(data.companyName), titleX, 32, {
      width: titleWidth,
      height: 40,
      ellipsis: true,
    });
    font(false, 10, '#CBD5E1').text(
      data.proposalType === 'CUSTOM' ? 'Customized Plan Proposal' : 'Plan Proposal',
      titleX,
      Math.min(doc.y + 3, 76),
      { width: titleWidth },
    );

    const right = { width: rightWidth, align: 'right' as const, lineBreak: false };
    font(false, 8, '#A7C4B8').text('PROPOSAL REFERENCE', rightX, 29, right);
    font(true, 12, '#FFFFFF').text(data.proposalNo, rightX, 41, right);
    font(false, 9, '#E2E8F0').text(`Date: ${formatDate(data.proposalDate)}`, rightX, 61, right);
    if (data.validUntil) {
      font(false, 9, '#E2E8F0').text(`Valid until: ${formatDate(data.validUntil)}`, rightX, 74, right);
    }

    // ── Customer & relationship manager ───────────────────────────────────────
    doc.y = HEADER_HEIGHT + 22;
    const manager = data.relationshipManager;
    const gap = 12;
    const cardWidth = manager ? (width - gap) / 2 : width;
    const cards = [
      { label: 'PREPARED FOR', title: data.customerName, lines: [data.businessName] },
      ...(manager
        ? [
            {
              label: 'YOUR RELATIONSHIP MANAGER',
              title: manager.name,
              lines: [manager.phone, manager.email].filter(Boolean) as string[],
            },
          ]
        : []),
    ];
    const inner = cardWidth - 28;
    const cardHeight = Math.max(
      ...cards.map(
        (card) =>
          34 +
          textHeight(safe(card.title), inner, 12, true) +
          card.lines.reduce((sum, line) => sum + textHeight(safe(line), inner, 9) + 2, 0),
      ),
    );
    const cardY = doc.y;
    cards.forEach((card, index) => {
      const x = MARGIN + index * (cardWidth + gap);
      doc.roundedRect(x, cardY, cardWidth, cardHeight, 7).fillAndStroke(CARD_BG, BORDER);
      font(true, 8, TEXT_MUTED).text(card.label, x + 14, cardY + 11, { width: inner });
      font(true, 12, TEXT).text(safe(card.title), x + 14, cardY + 24, { width: inner });
      card.lines.forEach((line) => {
        font(false, 9, TEXT_SECONDARY).text(safe(line), x + 14, doc.y + 2, { width: inner });
      });
    });
    doc.y = cardY + cardHeight + 18;

    // ── Package overview ──────────────────────────────────────────────────────
    sectionTitle('Package Overview', 70);
    const priceWidth = 170;
    const nameWidth = width - priceWidth - 40;
    const overviewHeight = Math.max(56, textHeight(safe(data.planName), nameWidth, 14, true) + 38);
    ensureSpace(overviewHeight);
    const overviewY = doc.y;
    doc.roundedRect(MARGIN, overviewY, width, overviewHeight, 7).fillAndStroke(SOFT_BG, '#CBE5D6');
    font(true, 14, BRAND_DARK).text(safe(data.planName), MARGIN + 14, overviewY + 12, { width: nameWidth });
    font(false, 9, TEXT_SECONDARY).text(`Billing cycle: ${cycleLabel}`, MARGIN + 14, doc.y + 4, {
      width: nameWidth,
    });
    const priceX = pageWidth - MARGIN - priceWidth - 14;
    const priceOpts = { width: priceWidth, align: 'right' as const, lineBreak: false };
    font(true, 17, BRAND_DARK).text(money(data.finalPrice), priceX, overviewY + 13, priceOpts);
    font(false, 8.5, TEXT_SECONDARY).text(`per ${per}, plus applicable taxes`, priceX, overviewY + 35, priceOpts);
    doc.y = overviewY + overviewHeight + 12;

    if (data.description) paragraph(data.description);
    else doc.y += 6;

    if (data.requirements) {
      sectionTitle('Your Requirements');
      paragraph(data.requirements);
    }

    // ── Services & deliverables table ─────────────────────────────────────────
    if (data.items.length) {
      const showFrequency = data.items.some((i) => i.frequency);
      const showPrice = data.items.some((i) => i.price !== undefined);
      const fixed = [
        { key: 'quantity', label: 'Quantity', width: 68 },
        ...(showFrequency ? [{ key: 'frequency', label: 'Frequency', width: 86 }] : []),
        ...(showPrice ? [{ key: 'price', label: `Price (${data.currency})`, width: 76 }] : []),
      ];
      const columns = [
        { key: 'index', label: '#', width: 28 },
        {
          key: 'name',
          label: 'Service / Deliverable',
          width: width - 28 - fixed.reduce((sum, c) => sum + c.width, 0),
        },
        ...fixed,
      ];
      const pad = 7;

      const headerRow = () => {
        const y = doc.y;
        doc.rect(MARGIN, y, width, 22).fill(BRAND_DARK);
        let x = MARGIN;
        for (const column of columns) {
          font(true, 8.5, '#FFFFFF').text(column.label, x + pad, y + 7, {
            width: column.width - pad,
            lineBreak: false,
          });
          x += column.width;
        }
        doc.y = y + 22;
      };

      sectionTitle('Included Services & Deliverables', 60);
      headerRow();

      data.items.forEach((item, index) => {
        const cells: Record<string, string> = {
          index: String(index + 1),
          quantity: item.quantity || '—',
          frequency: item.frequency || '—',
          price:
            item.price === undefined ? '—' : Number(item.price).toLocaleString('en-IN', { maximumFractionDigits: 2 }),
        };
        const nameColumn = columns[1].width - pad * 2;
        const nameHeight = textHeight(safe(item.name), nameColumn, 9.5, true);
        const detail = item.description ? safe(item.description) : '';
        const detailHeight = detail ? textHeight(detail, nameColumn, 8.5) + 2 : 0;
        const cellHeight = Math.max(
          ...columns.slice(2).map((c) => textHeight(safe(cells[c.key]), c.width - pad * 2, 9)),
        );
        const rowHeight = Math.max(nameHeight + detailHeight, cellHeight) + pad * 2;

        if (doc.y + rowHeight > bottom()) {
          doc.addPage();
          doc.y = MARGIN;
          headerRow();
        }

        const y = doc.y;
        doc.lineWidth(0.6).rect(MARGIN, y, width, rowHeight).fillAndStroke(index % 2 ? CARD_BG : '#FFFFFF', BORDER);
        let x = MARGIN;
        for (const column of columns) {
          const w = column.width - pad * 2;
          if (column.key === 'name') {
            font(true, 9.5, TEXT).text(safe(item.name), x + pad, y + pad, { width: w });
            if (detail) font(false, 8.5, TEXT_MUTED).text(detail, x + pad, y + pad + nameHeight + 2, { width: w });
          } else {
            font(false, 9, TEXT_SECONDARY).text(safe(cells[column.key]), x + pad, y + pad, { width: w });
          }
          x += column.width;
        }
        doc.y = y + rowHeight;
      });
      doc.y += 18;
    }

    // Software limits appear only when software is part of the package.
    const limits = data.limits;
    const limitText = limits
      ? [
          limits.userLimit ? `User seats: ${limits.userLimit}` : null,
          limits.leadLimit ? `Lead limit: ${limits.leadLimit}` : null,
          limits.storage ? `Storage: ${limits.storage}` : null,
        ]
          .filter(Boolean)
          .join('   •   ')
      : '';
    if (limitText) {
      sectionTitle('Software Limits');
      paragraph(limitText);
    }

    // ── Investment summary ────────────────────────────────────────────────────
    const tax = Math.round(data.finalPrice * (data.taxRate / 100));
    const rows: Array<[string, string]> = [
      ...(data.discount > 0
        ? ([
            ['Package price', money(data.finalPrice + data.discount)],
            ['Discount', `- ${money(data.discount)}`],
          ] as Array<[string, string]>)
        : []),
      [`Agreed package price (per ${per})`, money(data.finalPrice)],
      [`GST @ ${data.taxRate}%`, money(tax)],
    ];
    const summaryHeight = rows.length * 20 + 30;
    sectionTitle('Investment Summary', summaryHeight);
    rows.forEach(([label, value]) => {
      const y = doc.y;
      font(false, 10, TEXT_SECONDARY).text(label, MARGIN + 12, y + 5, { width: width / 2, lineBreak: false });
      font(true, 10, TEXT).text(value, MARGIN + width / 2, y + 5, {
        width: width / 2 - 12,
        align: 'right',
        lineBreak: false,
      });
      doc.lineWidth(0.6).moveTo(MARGIN, y + 20).lineTo(MARGIN + width, y + 20).stroke(BORDER);
      doc.y = y + 20;
    });
    const totalY = doc.y;
    doc.rect(MARGIN, totalY, width, 28).fill(BRAND_DARK);
    font(true, 11, '#FFFFFF').text(`Total payable per ${per} (incl. GST)`, MARGIN + 12, totalY + 9, {
      width: width / 2,
      lineBreak: false,
    });
    font(true, 12, '#FFFFFF').text(money(data.finalPrice + tax), MARGIN + width / 2, totalY + 8, {
      width: width / 2 - 12,
      align: 'right',
      lineBreak: false,
    });
    doc.y = totalY + 46;

    if (data.terms) {
      sectionTitle('Terms & Conditions');
      paragraph(data.terms, 9.5);
    }

    // ── Footer on every page ──────────────────────────────────────────────────
    const range = doc.bufferedPageRange();
    for (let i = 0; i < range.count; i += 1) {
      doc.switchToPage(i);
      const previousBottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0; // stops PDFKit adding a blank page for footer text
      const footerY = doc.page.height - 34;
      doc.lineWidth(0.75).moveTo(MARGIN, footerY - 8).lineTo(pageWidth - MARGIN, footerY - 8).stroke(BORDER);
      font(false, 8.5, TEXT_MUTED).text(`${safe(data.companyName)}  •  ${data.proposalNo}`, MARGIN, footerY, {
        width: width - 100,
        height: 11,
        ellipsis: true,
      });
      font(false, 8.5, TEXT_MUTED).text(`Page ${i + 1} of ${range.count}`, pageWidth - MARGIN - 90, footerY, {
        width: 90,
        align: 'right',
        lineBreak: false,
      });
      doc.page.margins.bottom = previousBottom;
    }

    doc.end();
  });
}
