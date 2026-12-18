-- Create independent DeletionAuditLog table for permanent hard-delete tracking
CREATE TABLE IF NOT EXISTS "deletion_audit_logs" (
    "id" SERIAL NOT NULL,
    "deleted_record_id" INTEGER NOT NULL,
    "record_type" TEXT NOT NULL,
    "previous_name" TEXT NOT NULL,
    "reference_id" TEXT,
    "deleted_by_id" INTEGER,
    "deleted_by_name" TEXT,
    "deleted_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reason" TEXT NOT NULL,
    "related_counts" JSONB,

    CONSTRAINT "deletion_audit_logs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "deletion_audit_logs_record_type_deleted_record_id_idx" ON "deletion_audit_logs"("record_type", "deleted_record_id");
CREATE INDEX IF NOT EXISTS "deletion_audit_logs_deleted_by_id_idx" ON "deletion_audit_logs"("deleted_by_id");
CREATE INDEX IF NOT EXISTS "deletion_audit_logs_deleted_at_idx" ON "deletion_audit_logs"("deleted_at");

-- Allow financial retention records to outlive hard-deleted Customers without orphaned references
ALTER TABLE "PaymentHistory" ALTER COLUMN "customerId" DROP NOT NULL;
ALTER TABLE "PaymentHistory" DROP CONSTRAINT IF EXISTS "PaymentHistory_customerId_fkey";
ALTER TABLE "PaymentHistory" ADD CONSTRAINT "PaymentHistory_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Invoice" ALTER COLUMN "customerId" DROP NOT NULL;
ALTER TABLE "Invoice" ALTER COLUMN "contactId" DROP NOT NULL;
ALTER TABLE "Invoice" DROP CONSTRAINT IF EXISTS "Invoice_customerId_fkey";
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Invoice" DROP CONSTRAINT IF EXISTS "Invoice_contactId_fkey";
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "Contact"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "subscription_installments" ALTER COLUMN "customerId" DROP NOT NULL;
ALTER TABLE "subscription_installments" ALTER COLUMN "subscriptionId" DROP NOT NULL;
ALTER TABLE "subscription_installments" DROP CONSTRAINT IF EXISTS "subscription_installments_customerId_fkey";
ALTER TABLE "subscription_installments" ADD CONSTRAINT "subscription_installments_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "subscription_installments" DROP CONSTRAINT IF EXISTS "subscription_installments_subscriptionId_fkey";
ALTER TABLE "subscription_installments" ADD CONSTRAINT "subscription_installments_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "customer_subscriptions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "commissions" ALTER COLUMN "customerId" DROP NOT NULL;
ALTER TABLE "commissions" DROP CONSTRAINT IF EXISTS "commissions_customerId_fkey";
ALTER TABLE "commissions" ADD CONSTRAINT "commissions_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Ensure Quotation and Visit do not block Lead hard deletion
ALTER TABLE "Quotation" DROP CONSTRAINT IF EXISTS "Quotation_leadId_fkey";
ALTER TABLE "Quotation" ADD CONSTRAINT "Quotation_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Visit" DROP CONSTRAINT IF EXISTS "Visit_leadId_fkey";
ALTER TABLE "Visit" ADD CONSTRAINT "Visit_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE SET NULL ON UPDATE CASCADE;
