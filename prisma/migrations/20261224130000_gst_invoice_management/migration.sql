-- GST Invoice Management: Customer GSTIN, Invoice GST fields, GeneralSetting GST config, and GstInvoiceRequest table

ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "gstin" TEXT;
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "stateCode" TEXT;
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "billingAddress" TEXT;

ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "isGstInvoice" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "gstin" TEXT;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "companyGstin" TEXT;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "placeOfSupply" TEXT;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "placeOfSupplyCode" TEXT;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "supplyType" TEXT;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "cgstAmount" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "sgstAmount" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "igstAmount" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "sacCode" TEXT;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "gstRate" DOUBLE PRECISION;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "proposalId" INTEGER;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "proposalRef" TEXT;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "workId" INTEGER;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "workRef" TEXT;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "gstRequestId" INTEGER;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "isImmutable" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "issuedAt" TIMESTAMP(3);
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "issuedById" INTEGER;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "issuedByName" TEXT;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "pdfS3Key" TEXT;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "creditNoteNo" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "Invoice_gstRequestId_key" ON "Invoice"("gstRequestId");

ALTER TABLE "InvoiceItem" ADD COLUMN IF NOT EXISTS "cgstAmount" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "InvoiceItem" ADD COLUMN IF NOT EXISTS "sgstAmount" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "InvoiceItem" ADD COLUMN IF NOT EXISTS "igstAmount" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "InvoiceItem" ADD COLUMN IF NOT EXISTS "sacHsnCode" TEXT;

ALTER TABLE "general_settings" ADD COLUMN IF NOT EXISTS "companyLegalName" TEXT;
ALTER TABLE "general_settings" ADD COLUMN IF NOT EXISTS "companyGstin" TEXT;
ALTER TABLE "general_settings" ADD COLUMN IF NOT EXISTS "companyState" TEXT;
ALTER TABLE "general_settings" ADD COLUMN IF NOT EXISTS "companyStateCode" TEXT;
ALTER TABLE "general_settings" ADD COLUMN IF NOT EXISTS "companyAddress" TEXT;
ALTER TABLE "general_settings" ADD COLUMN IF NOT EXISTS "companyEmail" TEXT;
ALTER TABLE "general_settings" ADD COLUMN IF NOT EXISTS "companyPhone" TEXT;
ALTER TABLE "general_settings" ADD COLUMN IF NOT EXISTS "invoicePrefix" TEXT NOT NULL DEFAULT 'INV';
ALTER TABLE "general_settings" ADD COLUMN IF NOT EXISTS "nextInvoiceSequence" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "general_settings" ADD COLUMN IF NOT EXISTS "defaultSacCode" TEXT;

CREATE TABLE IF NOT EXISTS "gst_invoice_requests" (
    "id" SERIAL NOT NULL,
    "requestNo" TEXT NOT NULL,
    "customerId" INTEGER NOT NULL,
    "proposalId" INTEGER,
    "proposalRef" TEXT,
    "workId" INTEGER,
    "workRef" TEXT,
    "invoiceId" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'REQUESTED',
    "requestedByUserId" INTEGER,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewedById" INTEGER,
    "reviewedByName" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "assignedAdminId" INTEGER,
    "assignedAdminName" TEXT,
    "rejectionReason" TEXT,
    "customerGstin" TEXT,
    "billingName" TEXT,
    "billingAddress" TEXT,
    "billingState" TEXT,
    "billingStateCode" TEXT,
    "notes" TEXT,
    "idempotencyKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "gst_invoice_requests_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "gst_invoice_requests_requestNo_key" ON "gst_invoice_requests"("requestNo");
CREATE UNIQUE INDEX IF NOT EXISTS "gst_invoice_requests_invoiceId_key" ON "gst_invoice_requests"("invoiceId");
CREATE UNIQUE INDEX IF NOT EXISTS "gst_invoice_requests_idempotencyKey_key" ON "gst_invoice_requests"("idempotencyKey");
CREATE INDEX IF NOT EXISTS "gst_invoice_requests_customerId_idx" ON "gst_invoice_requests"("customerId");
CREATE INDEX IF NOT EXISTS "gst_invoice_requests_status_idx" ON "gst_invoice_requests"("status");
CREATE INDEX IF NOT EXISTS "gst_invoice_requests_proposalId_idx" ON "gst_invoice_requests"("proposalId");
CREATE INDEX IF NOT EXISTS "gst_invoice_requests_workId_idx" ON "gst_invoice_requests"("workId");

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'gst_invoice_requests_customerId_fkey'
    ) THEN
        ALTER TABLE "gst_invoice_requests"
            ADD CONSTRAINT "gst_invoice_requests_customerId_fkey"
            FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'gst_invoice_requests_invoiceId_fkey'
    ) THEN
        ALTER TABLE "gst_invoice_requests"
            ADD CONSTRAINT "gst_invoice_requests_invoiceId_fkey"
            FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;
