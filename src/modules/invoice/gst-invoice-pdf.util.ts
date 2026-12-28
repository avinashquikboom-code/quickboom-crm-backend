import * as fs from 'fs';
import * as path from 'path';
import PDFDocument = require('pdfkit');
import { drawPdfHeaderLogo, getFullLogoBuffer } from '../../common/utils/report-branding.util';
import { formatInrCurrency } from '../receipt/receipt.service';

export interface GstCompanyConfig {
  companyLegalName: string;
  companyGstin: string;
  companyState: string;
  companyStateCode: string;
  companyAddress: string;
  companyEmail?: string | null;
  companyPhone?: string | null;
}

export interface GstInvoicePdfItem {
  description: string;
  sacHsnCode?: string | null;
  quantity: number;
  unitPrice: number;
  discount: number;
  taxableValue: number;
  taxRate: number;
  cgstAmount: number;
  sgstAmount: number;
  igstAmount: number;
  total: number;
}

export interface GstInvoicePdfPayload {
  invoiceNo: string;
  issueDate: Date;
  dueDate?: Date | null;
  status: string;
  proposalRef?: string | null;
  workRef?: string | null;
  company: GstCompanyConfig;
  customer: {
    id: number;
    name: string;
    companyName?: string | null;
    billingAddress: string;
    state?: string | null;
    stateCode?: string | null;
    email?: string | null;
    phone?: string | null;
    gstin?: string | null;
  };
  placeOfSupply: string;
  placeOfSupplyCode?: string | null;
  supplyType: 'INTRA_STATE' | 'INTER_STATE';
  items: GstInvoicePdfItem[];
  subTotal: number;
  discount: number;
  taxableAmount: number;
  cgstAmount: number;
  sgstAmount: number;
  igstAmount: number;
  taxAmount: number;
  extraCharges: number;
  roundOff: number;
  totalAmount: number;
  paidAmount: number;
  balanceAmount: number;
  notes?: string | null;
}

function resolveFontPaths(): { regular: string; bold: string } | null {
  const candidates = [
    {
      regular: path.join(process.cwd(), 'src/assets/fonts/DejaVuSans.ttf'),
      bold: path.join(process.cwd(), 'src/assets/fonts/DejaVuSans-Bold.ttf'),
    },
    {
      regular: '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
      bold: '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
    },
    {
      regular: '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
      bold: '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
    },
  ];
  for (const c of candidates) {
    if (fs.existsSync(c.regular) && fs.existsSync(c.bold)) {
      return c;
    }
  }
  return null;
}

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

export async function generateGstInvoicePdfBuffer(
  payload: GstInvoicePdfPayload,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    try {
      const doc = new PDFDocument({ margin: 36, size: 'A4' });
      const chunks: Buffer[] = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const fonts = resolveFontPaths();
      let regularFont = 'Helvetica';
      let boldFont = 'Helvetica-Bold';
      if (fonts) {
        doc.registerFont('GstRegular', fonts.regular);
        doc.registerFont('GstBold', fonts.bold);
        regularFont = 'GstRegular';
        boldFont = 'GstBold';
      }

      const primary = '#163A2E';
      const accent = '#22C55E';
      const dark = '#0F172A';
      const muted = '#475569';
      const border = '#CBD5E1';
      const lightBg = '#F8FAFC';

      // Top Header
      const { textStartX } = drawPdfHeaderLogo(doc, {
        x: 36,
        y: 36,
        maxWidth: 90,
        maxHeight: 50,
        customLogoBuffer: getFullLogoBuffer(),
      });

      const leftW = 280 - (textStartX - 36);
      doc
        .fillColor(primary)
        .fontSize(15)
        .font(boldFont)
        .text(payload.company.companyLegalName, textStartX, 36, { width: leftW });

      const companyMetaLines = [
        payload.company.companyAddress,
        `GSTIN: ${payload.company.companyGstin}`,
        `State: ${payload.company.companyState} (Code: ${payload.company.companyStateCode})`,
        [
          payload.company.companyEmail ? `Email: ${payload.company.companyEmail}` : '',
          payload.company.companyPhone ? `Ph: ${payload.company.companyPhone}` : '',
        ]
          .filter(Boolean)
          .join(' | '),
      ].filter(Boolean);

      doc
        .fillColor(muted)
        .fontSize(8)
        .font(regularFont)
        .text(companyMetaLines.join('\n'), textStartX, doc.y + 3, {
          width: leftW,
          lineGap: 1.5,
        });

      const leftBottomY = Math.max(92, doc.y + 6);

      // Right Header: TAX INVOICE
      doc
        .fillColor(dark)
        .fontSize(18)
        .font(boldFont)
        .text('TAX INVOICE', 330, 36, { width: 229, align: 'right' });
      doc
        .fillColor(accent)
        .fontSize(10.5)
        .font(boldFont)
        .text(payload.invoiceNo, 330, 58, { width: 229, align: 'right' });

      const fmtDate = (d: Date) =>
        new Date(d).toLocaleDateString('en-IN', {
          day: '2-digit',
          month: 'short',
          year: 'numeric',
        });

      const rightMeta = [
        `Invoice Date: ${fmtDate(payload.issueDate)}`,
        payload.dueDate ? `Due Date: ${fmtDate(payload.dueDate)}` : null,
        `Status: ${payload.status}`,
        payload.proposalRef ? `Proposal Ref: ${payload.proposalRef}` : null,
        payload.workRef ? `Work Ref: ${payload.workRef}` : null,
      ]
        .filter(Boolean)
        .join('\n');

      doc
        .fillColor(muted)
        .fontSize(8)
        .font(regularFont)
        .text(rightMeta, 330, 74, { width: 229, align: 'right', lineGap: 1.5 });

      const headerBottom = Math.max(leftBottomY, doc.y + 8, 126);
      doc.moveTo(36, headerBottom).lineTo(559, headerBottom).strokeColor(border).stroke();

      // Customer & Supply Info Box
      const infoTop = headerBottom + 10;
      doc.rect(36, infoTop, 255, 92).fillAndStroke(lightBg, border);
      doc.rect(304, infoTop, 255, 92).fillAndStroke(lightBg, border);

      doc
        .fillColor(primary)
        .fontSize(8)
        .font(boldFont)
        .text('BILLED TO (CUSTOMER)', 44, infoTop + 8);

      const custTitle = payload.customer.companyName || payload.customer.name;
      const custSubName =
        payload.customer.companyName &&
        payload.customer.name &&
        payload.customer.companyName !== payload.customer.name
          ? `Attn: ${payload.customer.name}`
          : null;

      const custLines = [
        custTitle,
        custSubName,
        payload.customer.billingAddress,
        payload.customer.state
          ? `State: ${payload.customer.state}${payload.customer.stateCode ? ` (${payload.customer.stateCode})` : ''}`
          : null,
        payload.customer.gstin ? `Customer GSTIN: ${payload.customer.gstin}` : 'GSTIN: Unregistered / Not Provided',
        [payload.customer.phone, payload.customer.email].filter(Boolean).join(' • ') || null,
      ].filter(Boolean);

      doc
        .fillColor(dark)
        .fontSize(8)
        .font(regularFont)
        .text(custLines.join('\n'), 44, infoTop + 21, { width: 239, lineGap: 1.5 });

      doc
        .fillColor(primary)
        .fontSize(8)
        .font(boldFont)
        .text('SUPPLY & TAX TREATMENT', 312, infoTop + 8);

      const supplyLines = [
        `Customer ID: #${payload.customer.id}`,
        `Place of Supply: ${payload.placeOfSupply}${payload.placeOfSupplyCode ? ` (Code: ${payload.placeOfSupplyCode})` : ''}`,
        `Supply Type: ${payload.supplyType === 'INTER_STATE' ? 'Inter-State (IGST)' : 'Intra-State (CGST + SGST)'}`,
        `Invoice Currency: INR`,
      ];
      doc
        .fillColor(dark)
        .fontSize(8)
        .font(regularFont)
        .text(supplyLines.join('\n'), 312, infoTop + 21, { width: 239, lineGap: 2 });

      // Line Items Table
      let y = infoTop + 104;
      doc.rect(36, y, 523, 22).fill(accent);
      doc.fillColor('#FFFFFF').fontSize(7.5).font(boldFont);
      doc.text('DESCRIPTION', 42, y + 7, { width: 150 });
      doc.text('SAC/HSN', 194, y + 7, { width: 48, align: 'center' });
      doc.text('QTY', 244, y + 7, { width: 28, align: 'right' });
      doc.text('TAXABLE', 276, y + 7, { width: 65, align: 'right' });
      doc.text('GST %', 345, y + 7, { width: 40, align: 'right' });
      doc.text('TAX AMT', 389, y + 7, { width: 70, align: 'right' });
      doc.text('TOTAL', 463, y + 7, { width: 90, align: 'right' });

      y += 24;
      for (const item of payload.items) {
        const descH = doc
          .font(boldFont)
          .fontSize(8)
          .heightOfString(item.description, { width: 150 });
        const rowH = Math.max(22, descH + 10);

        doc.rect(36, y, 523, rowH).strokeColor('#E2E8F0').stroke();
        doc.fillColor(dark).font(boldFont).fontSize(8).text(item.description, 42, y + 6, { width: 150 });
        doc.font(regularFont).fillColor(muted).text(item.sacHsnCode || '—', 194, y + 6, { width: 48, align: 'center' });
        doc.fillColor(dark).text(String(item.quantity), 244, y + 6, { width: 28, align: 'right' });
        doc.text(formatInrCurrency(item.taxableValue), 276, y + 6, { width: 65, align: 'right' });
        doc.text(`${round2(item.taxRate)}%`, 345, y + 6, { width: 40, align: 'right' });
        const itemTax = round2(item.cgstAmount + item.sgstAmount + item.igstAmount);
        doc.text(formatInrCurrency(itemTax), 389, y + 6, { width: 70, align: 'right' });
        doc.font(boldFont).text(formatInrCurrency(item.total), 463, y + 6, { width: 90, align: 'right' });
        y += rowH;
      }

      // Summary Boxes
      y += 14;
      const boxH = 128;
      doc.rect(36, y, 255, boxH).fillAndStroke(lightBg, border);
      doc.rect(304, y, 255, boxH).fillAndStroke(lightBg, border);

      doc.fillColor(primary).font(boldFont).fontSize(8.5).text('GST TAX BREAKDOWN', 44, y + 10);
      const taxRows: Array<[string, string]> = [
        ['Taxable Value:', formatInrCurrency(payload.taxableAmount)],
        ...(payload.supplyType === 'INTRA_STATE'
          ? ([
              ['CGST:', formatInrCurrency(payload.cgstAmount)],
              ['SGST:', formatInrCurrency(payload.sgstAmount)],
            ] as Array<[string, string]>)
          : ([['IGST:', formatInrCurrency(payload.igstAmount)]] as Array<[string, string]>)),
        ['Total GST:', formatInrCurrency(payload.taxAmount)],
      ];

      taxRows.forEach(([lbl, val], idx) => {
        const ry = y + 28 + idx * 16;
        doc.fillColor(muted).font(regularFont).fontSize(8).text(lbl, 44, ry, { width: 110 });
        doc.fillColor(dark).font(boldFont).text(val, 160, ry, { width: 120, align: 'right' });
      });

      doc.fillColor(primary).font(boldFont).fontSize(8.5).text('INVOICE SUMMARY', 312, y + 10);
      const summaryRows: Array<[string, string, boolean?]> = [
        ['Subtotal:', formatInrCurrency(payload.subTotal)],
        ...(payload.discount > 0.005
          ? ([['Discount:', `- ${formatInrCurrency(payload.discount)}`]] as Array<[string, string]>)
          : []),
        ['Total Tax (GST):', `+ ${formatInrCurrency(payload.taxAmount)}`],
        ...(payload.extraCharges > 0.005
          ? ([['Extra Charges:', `+ ${formatInrCurrency(payload.extraCharges)}`]] as Array<[string, string]>)
          : []),
        ...(Math.abs(payload.roundOff) > 0.005
          ? ([
              [
                'Round Off:',
                `${payload.roundOff > 0 ? '+' : '-'} ${formatInrCurrency(Math.abs(payload.roundOff))}`,
              ],
            ] as Array<[string, string]>)
          : []),
        ['Grand Total:', formatInrCurrency(payload.totalAmount), true],
        ['Amount Paid:', formatInrCurrency(payload.paidAmount)],
        ['Balance Due:', formatInrCurrency(payload.balanceAmount), true],
      ];

      summaryRows.forEach(([lbl, val, strong], idx) => {
        const ry = y + 26 + idx * 13;
        doc.fillColor(strong ? dark : muted).font(strong ? boldFont : regularFont).fontSize(strong ? 8.5 : 7.8).text(lbl, 312, ry, { width: 120 });
        doc.fillColor(strong ? primary : dark).font(boldFont).fontSize(strong ? 8.5 : 7.8).text(val, 434, ry, { width: 115, align: 'right' });
      });

      // Signatory & Notes
      const signY = y + boxH + 18;
      if (payload.notes) {
        doc
          .fillColor(muted)
          .font(regularFont)
          .fontSize(7.5)
          .text(`Notes: ${payload.notes}`, 36, signY, { width: 300 });
      }
      doc
        .fillColor(dark)
        .font(boldFont)
        .fontSize(8.5)
        .text(`For ${payload.company.companyLegalName}`, 340, signY, { width: 219, align: 'right' });
      doc
        .fillColor(muted)
        .font(regularFont)
        .fontSize(8)
        .text('Authorized Signatory', 340, signY + 28, { width: 219, align: 'right' });

      doc
        .fillColor(muted)
        .fontSize(7)
        .text(
          'This is a computer-generated GST Tax Invoice issued through QB Suite.',
          36,
          780,
          { width: 523, align: 'center' },
        );

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}
