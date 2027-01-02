import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * Indian Financial Year (April–March) in YYYY-YY format, e.g.:
 * - 2026-04-01 -> "2026-27"
 * - 2027-01-02 -> "2026-27"
 * - 2027-04-01 -> "2027-28"
 */
export function getIndianFinancialYear(date: Date = new Date()): string {
  const d = new Date(date);
  const year = d.getFullYear();
  const month = d.getMonth(); // 0 = Jan ... 3 = April
  const startYear = month >= 3 ? year : year - 1;
  const endShort = String((startYear + 1) % 100).padStart(2, '0');
  return `${startYear}-${endShort}`;
}

function cleanPrefix(val: string | null | undefined, fallback: string): string {
  const cleaned = String(val || fallback)
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, '');
  return cleaned || fallback;
}

/**
 * Atomically allocates the next sequential Final Tax Invoice number:
 * e.g. QB/INV/2026-27/000001
 */
export async function allocateNextTaxInvoiceNumber(
  tx: Prisma.TransactionClient | PrismaService,
  issueDate: Date = new Date(),
): Promise<string> {
  await (tx as any).generalSetting.upsert({
    where: { singletonKey: 'DEFAULT' },
    create: { singletonKey: 'DEFAULT' },
    update: {},
  });

  const rows: Array<{
    seq: number;
    invoiceBrandPrefix: string | null;
    invoicePrefix: string | null;
  }> = await (tx as any).$queryRaw`
    UPDATE "general_settings"
    SET "nextInvoiceSequence" = "nextInvoiceSequence" + 1
    WHERE "singletonKey" = 'DEFAULT'
    RETURNING
      ("nextInvoiceSequence" - 1) AS "seq",
      "invoiceBrandPrefix",
      "invoicePrefix"
  `;

  const row = rows?.[0];
  const seq = Math.max(1, Number(row?.seq || 1));
  const brand = cleanPrefix(row?.invoiceBrandPrefix, 'QB');
  const invPrefix = cleanPrefix(row?.invoicePrefix, 'INV');
  const fy = getIndianFinancialYear(issueDate);
  return `${brand}/${invPrefix}/${fy}/${String(seq).padStart(6, '0')}`;
}

/**
 * Atomically allocates the next sequential Payment Receipt number:
 * e.g. QB/REC/2026-27/000001
 */
export async function allocateNextPaymentReceiptNumber(
  tx: Prisma.TransactionClient | PrismaService,
  paymentDate: Date = new Date(),
): Promise<string> {
  await (tx as any).generalSetting.upsert({
    where: { singletonKey: 'DEFAULT' },
    create: { singletonKey: 'DEFAULT' },
    update: {},
  });

  const rows: Array<{
    seq: number;
    invoiceBrandPrefix: string | null;
    receiptPrefix: string | null;
  }> = await (tx as any).$queryRaw`
    UPDATE "general_settings"
    SET "nextReceiptSequence" = "nextReceiptSequence" + 1
    WHERE "singletonKey" = 'DEFAULT'
    RETURNING
      ("nextReceiptSequence" - 1) AS "seq",
      "invoiceBrandPrefix",
      "receiptPrefix"
  `;

  const row = rows?.[0];
  const seq = Math.max(1, Number(row?.seq || 1));
  const brand = cleanPrefix(row?.invoiceBrandPrefix, 'QB');
  const recPrefix = cleanPrefix(row?.receiptPrefix, 'REC');
  const fy = getIndianFinancialYear(paymentDate);
  return `${brand}/${recPrefix}/${fy}/${String(seq).padStart(6, '0')}`;
}
