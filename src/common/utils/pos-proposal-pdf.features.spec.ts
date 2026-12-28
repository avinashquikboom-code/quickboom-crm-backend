import * as zlib from 'zlib';
import { generatePosProposalPdfBuffer, PosProposalPdfInput } from './pos-proposal-pdf.util';

const pdfText = (buf: Buffer): string => {
  const raw = buf.toString('latin1');
  let text = '';
  for (const m of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    let data: string;
    try {
      data = zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1');
    } catch {
      continue;
    }
    for (const tj of data.matchAll(/\[(.*?)\] TJ/g)) {
      for (const hex of tj[1].matchAll(/<([0-9a-f]+)>/g)) text += Buffer.from(hex[1], 'hex').toString('latin1');
      text += '\n';
    }
  }
  return text;
};
const pageCount = (buf: Buffer) => (buf.toString('latin1').match(/\/Type\s*\/Page\b(?!s)/g) || []).length;

const plan = (name: string, features: string[]) => ({
  planName: name,
  planType: 'MONTHLY',
  quantity: 1,
  unitPrice: 1000,
  lineTotal: 1000,
  features,
});
const list = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix} feature ${i + 1}`);
const render = (items: PosProposalPdfInput['items']) =>
  generatePosProposalPdfBuffer({
    proposalNumber: 'P-1',
    status: 'SENT',
    posDate: new Date('2026-12-28'),
    customerName: 'Acme',
    subtotal: 1000,
    discountType: 'FIXED',
    discountValue: 0,
    discountAmount: 0,
    netTotal: 1000,
    companyName: 'Sample Co',
    items,
  });

describe("POS proposal PDF - WHAT'S INCLUDED", () => {
  it.each([1, 5, 10, 25, 150])('prints all %i features once, without blank pages', async (n) => {
    const buf = await render([plan('Alpha', list('Alpha', n))]);
    const lines = pdfText(buf).split('\n');
    expect(lines).toContain("WHAT'S INCLUDED");
    for (const f of list('Alpha', n)) expect(lines.filter((l) => l === f)).toHaveLength(1);
    expect(pageCount(buf)).toBeLessThanOrEqual(n > 25 ? 4 : 2);
  });

  it('keeps each plan under its own name and adds nothing for custom rows', async () => {
    const buf = await render([
      plan('Alpha', list('Alpha', 6)),
      plan('Custom setup', []),
      plan('Beta', list('Beta', 30)),
    ]);
    const text = pdfText(buf);
    const section = text.slice(text.indexOf("WHAT'S INCLUDED"));
    expect(section.indexOf('Alpha feature 6')).toBeLessThan(section.indexOf('Beta\n'));
    expect(section.indexOf('Beta\n')).toBeLessThan(section.indexOf('Beta feature 1'));
    expect(section).not.toContain('Custom setup');
    expect(section).toContain('Beta feature 30');
  });

  it('wraps long descriptions', async () => {
    const long = 'Dedicated campaign planning with weekly reviews and reporting '.repeat(6).trim();
    const buf = await render([plan('Alpha', [long, 'Short one', long])]);
    expect(pdfText(buf)).toContain('Short one');
    expect(pageCount(buf)).toBeLessThanOrEqual(2);
  });

  it('hides the section when no item has features', async () => {
    const buf = await render([plan('Custom', []), { ...plan('Other', ['  ']), description: 'Note' }]);
    expect(pdfText(buf)).not.toContain("WHAT'S INCLUDED");
    expect(pageCount(buf)).toBe(1);
  });
});
