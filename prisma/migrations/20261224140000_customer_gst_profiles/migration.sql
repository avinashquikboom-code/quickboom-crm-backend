-- Customer-wise GST Billing Profiles & Immutable Invoice Billing Snapshot

ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "gstProfileId" INTEGER;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "billingSnapshot" JSONB;

CREATE TABLE IF NOT EXISTS "customer_gst_profiles" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "legalName" TEXT NOT NULL,
    "gstin" TEXT,
    "billingAddress" TEXT,
    "addressLine1" TEXT,
    "addressLine2" TEXT,
    "city" TEXT,
    "state" TEXT,
    "stateCode" TEXT,
    "pincode" TEXT,
    "country" TEXT NOT NULL DEFAULT 'India',
    "contactNumber" TEXT,
    "billingEmail" TEXT,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "verificationStatus" TEXT NOT NULL DEFAULT 'UNVERIFIED',
    "isVerified" BOOLEAN NOT NULL DEFAULT false,
    "verifiedAt" TIMESTAMP(3),
    "verifiedById" INTEGER,
    "verifiedByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "customer_gst_profiles_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "customer_gst_profiles_customerId_gstin_key" ON "customer_gst_profiles"("customerId", "gstin");
CREATE INDEX IF NOT EXISTS "customer_gst_profiles_customerId_idx" ON "customer_gst_profiles"("customerId");
CREATE INDEX IF NOT EXISTS "customer_gst_profiles_gstin_idx" ON "customer_gst_profiles"("gstin");
CREATE INDEX IF NOT EXISTS "customer_gst_profiles_deletedAt_idx" ON "customer_gst_profiles"("deletedAt");

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'customer_gst_profiles_customerId_fkey'
    ) THEN
        ALTER TABLE "customer_gst_profiles"
            ADD CONSTRAINT "customer_gst_profiles_customerId_fkey"
            FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'Invoice_gstProfileId_fkey'
    ) THEN
        ALTER TABLE "Invoice"
            ADD CONSTRAINT "Invoice_gstProfileId_fkey"
            FOREIGN KEY ("gstProfileId") REFERENCES "customer_gst_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;
