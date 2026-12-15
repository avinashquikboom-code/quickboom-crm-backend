-- AlterTable: Invoice (POS billing metadata)
ALTER TABLE "Invoice"
  ADD COLUMN IF NOT EXISTS "source" TEXT DEFAULT 'SUBSCRIPTION',
  ADD COLUMN IF NOT EXISTS "storeName" TEXT,
  ADD COLUMN IF NOT EXISTS "branchName" TEXT,
  ADD COLUMN IF NOT EXISTS "salespersonId" INTEGER,
  ADD COLUMN IF NOT EXISTS "salespersonName" TEXT,
  ADD COLUMN IF NOT EXISTS "extraCharges" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "roundOff" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "orderStatus" TEXT DEFAULT 'COMPLETED',
  ADD COLUMN IF NOT EXISTS "leadId" INTEGER,
  ADD COLUMN IF NOT EXISTS "idempotencyKey" TEXT,
  ADD COLUMN IF NOT EXISTS "isWalkIn" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "walkInName" TEXT,
  ADD COLUMN IF NOT EXISTS "walkInPhone" TEXT;

-- AlterTable: InvoiceItem (support Plans & custom items in addition to Products)
ALTER TABLE "InvoiceItem" DROP CONSTRAINT IF EXISTS "InvoiceItem_productId_fkey";
ALTER TABLE "InvoiceItem"
  ALTER COLUMN "productId" DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS "planId" INTEGER,
  ADD COLUMN IF NOT EXISTS "itemName" TEXT,
  ADD COLUMN IF NOT EXISTS "itemCode" TEXT,
  ADD COLUMN IF NOT EXISTS "mrp" DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS "discount" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "taxRate" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "taxAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "billingCycle" TEXT;

ALTER TABLE "InvoiceItem"
  ADD CONSTRAINT "InvoiceItem_productId_fkey"
  FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- CreateTable: pos_hold_bills
CREATE TABLE IF NOT EXISTS "pos_hold_bills" (
  "id" SERIAL NOT NULL,
  "tenantId" INTEGER NOT NULL,
  "holdNo" TEXT NOT NULL,
  "customerId" INTEGER,
  "leadId" INTEGER,
  "customerSnapshot" JSONB,
  "storeName" TEXT,
  "branchName" TEXT,
  "salespersonId" INTEGER,
  "salespersonName" TEXT,
  "items" JSONB NOT NULL,
  "discountType" TEXT NOT NULL DEFAULT 'PERCENTAGE',
  "discountValue" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "extraCharges" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "estimatedTotal" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "status" TEXT NOT NULL DEFAULT 'HELD',
  "notes" TEXT,
  "convertedInvoiceId" INTEGER,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "pos_hold_bills_pkey" PRIMARY KEY ("id")
);

-- CreateTable: pos_sales_returns
CREATE TABLE IF NOT EXISTS "pos_sales_returns" (
  "id" SERIAL NOT NULL,
  "tenantId" INTEGER NOT NULL,
  "returnNo" TEXT NOT NULL,
  "invoiceId" INTEGER NOT NULL,
  "customerId" INTEGER NOT NULL,
  "items" JSONB NOT NULL,
  "returnAmount" DOUBLE PRECISION NOT NULL,
  "refundMethod" TEXT NOT NULL DEFAULT 'CASH',
  "refundStatus" TEXT NOT NULL DEFAULT 'REFUNDED',
  "reason" TEXT,
  "processedById" INTEGER,
  "processedByName" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "pos_sales_returns_pkey" PRIMARY KEY ("id")
);

-- Indexes & Foreign Keys
CREATE UNIQUE INDEX IF NOT EXISTS "Invoice_idempotencyKey_key" ON "Invoice"("idempotencyKey");
CREATE INDEX IF NOT EXISTS "Invoice_source_idx" ON "Invoice"("source");
CREATE INDEX IF NOT EXISTS "Invoice_issueDate_idx" ON "Invoice"("issueDate");

CREATE UNIQUE INDEX IF NOT EXISTS "pos_hold_bills_holdNo_key" ON "pos_hold_bills"("holdNo");
CREATE INDEX IF NOT EXISTS "pos_hold_bills_tenantId_status_idx" ON "pos_hold_bills"("tenantId", "status");
CREATE INDEX IF NOT EXISTS "pos_hold_bills_createdAt_idx" ON "pos_hold_bills"("createdAt");

CREATE UNIQUE INDEX IF NOT EXISTS "pos_sales_returns_returnNo_key" ON "pos_sales_returns"("returnNo");
CREATE INDEX IF NOT EXISTS "pos_sales_returns_tenantId_createdAt_idx" ON "pos_sales_returns"("tenantId", "createdAt");
CREATE INDEX IF NOT EXISTS "pos_sales_returns_invoiceId_idx" ON "pos_sales_returns"("invoiceId");
CREATE INDEX IF NOT EXISTS "pos_sales_returns_customerId_idx" ON "pos_sales_returns"("customerId");

ALTER TABLE "pos_sales_returns" DROP CONSTRAINT IF EXISTS "pos_sales_returns_invoiceId_fkey";
ALTER TABLE "pos_sales_returns"
  ADD CONSTRAINT "pos_sales_returns_invoiceId_fkey"
  FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE CASCADE ON UPDATE CASCADE;
