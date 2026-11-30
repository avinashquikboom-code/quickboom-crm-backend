import * as fs from 'fs';
import * as path from 'path';
import PDFDocument = require('pdfkit');
import { drawPdfHeaderLogo } from '../../common/utils/report-branding.util';

/**
 * Shared A4 layout for monthly HRM report PDFs.
 * - Roboto (packaged) instead of Helvetica, which has no ₹ glyph.
 * - Tables repeat their header row on every page and never split a row.
 * - Footer with page numbers and generation time is drawn with the bottom margin
 *   lifted, so pdfkit never auto-adds a blank trailing page.
 */

export const COLORS = {
  brand: '#163A2E',
  brandSoft: '#EAF4EF',
  ink: '#0F172A',
  muted: '#64748B',
  line: '#E2E8F0',
  zebra: '#F8FAFC',
  good: '#15803D',
  warn: '#B45309',
  bad: '#B91C1C',
  info: '#1D4ED8',
};

const PAGE = { margin: 36, footer: 28 };

let fontDir: string | null | undefined;
function resolveFontDir() {
  if (fontDir !== undefined) return fontDir;
  const candidates = [
    path.resolve(__dirname, '../../assets/fonts'),
    path.resolve(__dirname, '../../src/assets/fonts'),
    path.resolve(process.cwd(), 'dist/src/assets/fonts'),
    path.resolve(process.cwd(), 'src/assets/fonts'),
  ];
  fontDir = candidates.find((dir) => fs.existsSync(path.join(dir, 'Roboto-Regular.ttf'))) || null;
  return fontDir;
}

/** Registers 'Regular' and 'Bold'. Falls back to Helvetica (without ₹) only if the fonts are missing. */
export function registerReportFonts(doc: PDFKit.PDFDocument) {
  const dir = resolveFontDir();
  if (dir) {
    doc.registerFont('Regular', path.join(dir, 'Roboto-Regular.ttf'));
    doc.registerFont('Bold', path.join(dir, 'Roboto-Bold.ttf'));
    return true;
  }
  doc.registerFont('Regular', 'Helvetica');
  doc.registerFont('Bold', 'Helvetica-Bold');
  return false;
}

export function inr(amount: number | null | undefined, fractionDigits = 0) {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  }).format(Number(amount) || 0);
}

export function num(value: number | null | undefined, digits = 2) {
  const n = Number(value) || 0;
  return Number.isInteger(n) ? n.toLocaleString('en-IN') : n.toLocaleString('en-IN', { maximumFractionDigits: digits });
}

export function istDateTime(value: Date) {
  return value.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true });
}

export type ReportHeader = {
  title: string;
  companyName: string;
  period: string;
  generatedAt: Date;
  badge?: { text: string; color: string } | null;
  employee: { name: string; code: string; department: string; designation: string; extra?: Array<[string, string]> };
};

export class ReportPdf {
  readonly doc: PDFKit.PDFDocument;
  private readonly chunks: Buffer[] = [];
  private readonly done: Promise<Buffer>;
  readonly left = PAGE.margin;
  readonly width: number;

  constructor(private readonly header: ReportHeader) {
    this.doc = new PDFDocument({ size: 'A4', margins: { top: PAGE.margin, left: PAGE.margin, right: PAGE.margin, bottom: PAGE.margin + PAGE.footer }, bufferPages: true });
    registerReportFonts(this.doc);
    this.width = this.doc.page.width - PAGE.margin * 2;
    this.done = new Promise((resolve, reject) => {
      this.doc.on('data', (chunk) => this.chunks.push(chunk));
      this.doc.on('end', () => resolve(Buffer.concat(this.chunks)));
      this.doc.on('error', reject);
    });
    this.drawFirstPageHeader();
  }

  get bottom() {
    return this.doc.page.height - this.doc.page.margins.bottom;
  }

  private drawFirstPageHeader() {
    const { doc } = this;
    const h = this.header;
    doc.rect(0, 0, doc.page.width, 78).fill(COLORS.brand);
    const { textStartX } = drawPdfHeaderLogo(doc, { x: PAGE.margin, y: 16, maxWidth: 46, maxHeight: 46 });
    doc.fillColor('#FFFFFF').font('Bold').fontSize(16).text(h.companyName || 'QB Suite', textStartX, 20, { width: 300, lineBreak: false, ellipsis: true });
    doc.font('Regular').fontSize(10).text(h.title, textStartX, 44, { width: 300, lineBreak: false });
    doc.font('Bold').fontSize(10).text(h.period, PAGE.margin, 22, { width: this.width, align: 'right' });
    doc.font('Regular').fontSize(8).text(`Generated ${istDateTime(h.generatedAt)} IST`, PAGE.margin, 40, { width: this.width, align: 'right' });
    let y = 92;
    if (h.badge) {
      doc.font('Bold').fontSize(9);
      const badgeH = doc.heightOfString(h.badge.text, { width: this.width - 20 }) + 12;
      doc.roundedRect(PAGE.margin, y, this.width, badgeH, 4).fill(h.badge.color);
      doc.fillColor('#FFFFFF').font('Bold').fontSize(9).text(h.badge.text, PAGE.margin + 10, y + 6, { width: this.width - 20 });
      y += badgeH + 8;
    }
    const fields: Array<[string, string]> = [
      ['Employee', h.employee.name],
      ['Employee ID', h.employee.code],
      ['Department', h.employee.department],
      ['Designation', h.employee.designation],
      ...(h.employee.extra || []),
    ];
    const cols = 4;
    const colW = this.width / cols;
    const rows = Math.ceil(fields.length / cols);
    doc.roundedRect(PAGE.margin, y, this.width, rows * 30 + 10, 6).fill(COLORS.zebra);
    fields.forEach(([label, value], index) => {
      const x = PAGE.margin + (index % cols) * colW + 10;
      const top = y + 8 + Math.floor(index / cols) * 30;
      doc.fillColor(COLORS.muted).font('Regular').fontSize(7.5).text(label.toUpperCase(), x, top, { width: colW - 16, lineBreak: false });
      // One line only: height + ellipsis makes pdfkit truncate instead of wrapping into the next row.
      doc.fillColor(COLORS.ink).font('Bold').fontSize(9.5).text(value || '—', x, top + 10, { width: colW - 16, height: 12, ellipsis: true });
    });
    doc.y = y + rows * 30 + 22;
  }

  /** Starts a new page when fewer than `needed` points remain. */
  ensure(needed: number) {
    if (this.doc.y + needed > this.bottom) {
      this.doc.addPage();
      this.doc.y = PAGE.margin;
    }
  }

  section(title: string, note?: string) {
    this.ensure(note ? 60 : 44);
    const { doc } = this;
    doc.moveDown(0.3);
    doc.fillColor(COLORS.brand).font('Bold').fontSize(11).text(title, this.left, doc.y, { width: this.width });
    if (note) doc.fillColor(COLORS.muted).font('Regular').fontSize(8).text(note, this.left, doc.y + 1, { width: this.width });
    doc.moveTo(this.left, doc.y + 3).lineTo(this.left + this.width, doc.y + 3).lineWidth(0.6).stroke(COLORS.line);
    doc.y += 9;
  }

  /** Grid of summary cards: label, value, optional sub-line and accent colour. */
  cards(items: Array<{ label: string; value: string; sub?: string; color?: string }>, perRow = 4) {
    const { doc } = this;
    const gap = 8;
    const w = (this.width - gap * (perRow - 1)) / perRow;
    const h = 50;
    for (let i = 0; i < items.length; i += perRow) {
      this.ensure(h + gap);
      const top = doc.y;
      items.slice(i, i + perRow).forEach((item, j) => {
        const x = this.left + j * (w + gap);
        doc.roundedRect(x, top, w, h, 6).lineWidth(0.6).fillAndStroke('#FFFFFF', COLORS.line);
        doc.rect(x, top + 8, 2.5, h - 16).fill(item.color || COLORS.brand);
        doc.fillColor(COLORS.muted).font('Regular').fontSize(7).text(item.label.toUpperCase(), x + 10, top + 8, { width: w - 16, lineBreak: false, ellipsis: true });
        doc.fillColor(item.color || COLORS.ink).font('Bold').fontSize(13).text(item.value, x + 10, top + 19, { width: w - 16, lineBreak: false, ellipsis: true });
        if (item.sub) doc.fillColor(COLORS.muted).font('Regular').fontSize(7).text(item.sub, x + 10, top + 36, { width: w - 16, lineBreak: false, ellipsis: true });
      });
      doc.y = top + h + gap;
    }
  }

  /** One horizontal stacked bar with a legend: shares of a whole (e.g. days by status). */
  stackedBar(parts: Array<{ label: string; value: number; color: string }>) {
    const total = parts.reduce((sum, part) => sum + Math.max(0, part.value), 0);
    if (total <= 0) return;
    this.ensure(48);
    const { doc } = this;
    const top = doc.y;
    let x = this.left;
    for (const part of parts) {
      if (part.value <= 0) continue;
      const w = (part.value / total) * this.width;
      doc.rect(x, top, w, 12).fill(part.color);
      x += w;
    }
    let lx = this.left;
    let ly = top + 18;
    doc.font('Regular').fontSize(7.5);
    for (const part of parts) {
      if (part.value <= 0) continue;
      const label = `${part.label}: ${num(part.value)}`;
      const w = doc.widthOfString(label) + 18;
      if (lx + w > this.left + this.width) { lx = this.left; ly += 12; }
      doc.rect(lx, ly + 1.5, 7, 7).fill(part.color);
      doc.fillColor(COLORS.ink).text(label, lx + 10, ly, { lineBreak: false });
      lx += w;
    }
    doc.y = ly + 16;
  }

  /** Key/value rows, e.g. earnings or deductions. `strong` rows are bold with a rule above. */
  keyValues(rows: Array<{ label: string; value: string; strong?: boolean; note?: string }>) {
    const { doc } = this;
    for (const row of rows) {
      doc.font(row.strong ? 'Bold' : 'Regular').fontSize(9);
      const labelH = doc.heightOfString(row.label + (row.note ? ` (${row.note})` : ''), { width: this.width * 0.68 });
      const h = Math.max(16, labelH + 6);
      this.ensure(h);
      const top = doc.y;
      if (row.strong) doc.moveTo(this.left, top).lineTo(this.left + this.width, top).lineWidth(0.6).stroke(COLORS.line);
      doc.fillColor(COLORS.ink).font(row.strong ? 'Bold' : 'Regular').fontSize(9)
        .text(row.label, this.left + 4, top + 3, { width: this.width * 0.68, continued: Boolean(row.note) });
      if (row.note) doc.fillColor(COLORS.muted).font('Regular').fontSize(7.5).text(` (${row.note})`);
      doc.fillColor(COLORS.ink).font(row.strong ? 'Bold' : 'Regular').fontSize(9)
        .text(row.value, this.left + this.width * 0.7, top + 3, { width: this.width * 0.3 - 4, align: 'right' });
      doc.y = top + h;
    }
    doc.y += 4;
  }

  /**
   * Table with repeated header on each page. `widths` are fractions of the content width.
   * Rows are measured first and never split across pages.
   */
  table(columns: Array<{ title: string; width: number; align?: 'left' | 'right' | 'center' }>, rows: string[][], options: { empty?: string; rowColor?: (row: string[]) => string | null } = {}) {
    const { doc } = this;
    const total = columns.reduce((sum, column) => sum + column.width, 0);
    const widths = columns.map((column) => (column.width / total) * this.width);
    const pad = 4;
    const drawHeader = () => {
      const top = doc.y;
      doc.font('Bold').fontSize(7.5);
      const h = Math.max(...columns.map((column, i) => doc.heightOfString(column.title, { width: widths[i] - pad * 2 }))) + 8;
      doc.rect(this.left, top, this.width, h).fill(COLORS.brand);
      let x = this.left;
      columns.forEach((column, i) => {
        doc.fillColor('#FFFFFF').font('Bold').fontSize(7.5).text(column.title, x + pad, top + 4, { width: widths[i] - pad * 2, align: column.align || 'left' });
        x += widths[i];
      });
      doc.y = top + h;
    };
    if (!rows.length) {
      this.ensure(40);
      drawHeader();
      doc.fillColor(COLORS.muted).font('Regular').fontSize(8.5).text(options.empty || 'No records for this period.', this.left + pad, doc.y + 6, { width: this.width - pad * 2 });
      doc.y += 8;
      return;
    }
    this.ensure(44);
    drawHeader();
    rows.forEach((row, index) => {
      doc.font('Regular').fontSize(8);
      const h = Math.max(...row.map((cell, i) => doc.heightOfString(cell ?? '', { width: widths[i] - pad * 2 }))) + 7;
      if (doc.y + h > this.bottom) {
        doc.addPage();
        doc.y = PAGE.margin;
        drawHeader();
      }
      const top = doc.y;
      const tint = options.rowColor?.(row) || (index % 2 ? COLORS.zebra : null);
      if (tint) doc.rect(this.left, top, this.width, h).fill(tint);
      let x = this.left;
      row.forEach((cell, i) => {
        doc.fillColor(COLORS.ink).font('Regular').fontSize(8).text(cell ?? '', x + pad, top + 3.5, { width: widths[i] - pad * 2, align: columns[i].align || 'left' });
        x += widths[i];
      });
      doc.y = top + h;
    });
    doc.moveTo(this.left, doc.y).lineTo(this.left + this.width, doc.y).lineWidth(0.6).stroke(COLORS.line);
    doc.y += 8;
  }

  paragraph(text: string, color = COLORS.muted, size = 8) {
    const { doc } = this;
    doc.font('Regular').fontSize(size);
    this.ensure(doc.heightOfString(text, { width: this.width }) + 6);
    doc.fillColor(color).text(text, this.left, doc.y, { width: this.width });
    doc.y += 4;
  }

  /** Adds "Page x of y" and the timestamp to every page, then returns the PDF bytes. */
  async finish() {
    const { doc } = this;
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i += 1) {
      doc.switchToPage(i);
      const savedBottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      const y = doc.page.height - PAGE.margin - 8;
      doc.moveTo(PAGE.margin, y - 6).lineTo(PAGE.margin + this.width, y - 6).lineWidth(0.5).stroke(COLORS.line);
      doc.fillColor(COLORS.muted).font('Regular').fontSize(7)
        .text(`${this.header.companyName} · ${this.header.title} · ${this.header.employee.code} · ${this.header.period}`, PAGE.margin, y, { width: this.width * 0.7, lineBreak: false, ellipsis: true });
      doc.text(`Page ${i - range.start + 1} of ${range.count}`, PAGE.margin, y, { width: this.width, align: 'right', lineBreak: false });
      doc.page.margins.bottom = savedBottom;
    }
    doc.end();
    return this.done;
  }
}
