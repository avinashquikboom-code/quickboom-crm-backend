-- Add platform visibility and default plan designations to Plan
ALTER TABLE "Plan"
  ADD COLUMN IF NOT EXISTS "showOnCustomerApp" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "showOnWebsite" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "isDefaultCustomerApp" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "isDefaultWebsite" BOOLEAN NOT NULL DEFAULT false;
