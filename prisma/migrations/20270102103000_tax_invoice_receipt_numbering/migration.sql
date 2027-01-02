-- Safe additive forward migration for sequential Tax Invoice & Payment Receipt numbering
ALTER TABLE "Invoice"
  ADD COLUMN IF NOT EXISTS "taxInvoiceNo" TEXT,
  ADD COLUMN IF NOT EXISTS "taxInvoiceIssuedAt" TIMESTAMP(3);

CREATE UNIQUE INDEX IF NOT EXISTS "Invoice_taxInvoiceNo_key" ON "Invoice"("taxInvoiceNo");

ALTER TABLE "general_settings"
  ADD COLUMN IF NOT EXISTS "invoiceBrandPrefix" TEXT NOT NULL DEFAULT 'QB',
  ADD COLUMN IF NOT EXISTS "receiptPrefix" TEXT NOT NULL DEFAULT 'REC',
  ADD COLUMN IF NOT EXISTS "nextReceiptSequence" INTEGER NOT NULL DEFAULT 1;
