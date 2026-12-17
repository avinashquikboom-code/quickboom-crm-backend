-- Global (bill-level) discount entered in POS: kept so the Customer App can show "Discount (10%)".
-- Additive and nullable: existing invoices are unaffected.
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "discountType" TEXT;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "discountValue" DOUBLE PRECISION;
