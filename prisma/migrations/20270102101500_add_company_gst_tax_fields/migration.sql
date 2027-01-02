-- Safe additive forward migration for Company GST & Tax configuration on general_settings
ALTER TABLE "general_settings"
  ADD COLUMN IF NOT EXISTS "companyTradeName" TEXT,
  ADD COLUMN IF NOT EXISTS "gstRegistrationStatus" TEXT NOT NULL DEFAULT 'REGISTERED',
  ADD COLUMN IF NOT EXISTS "companyPan" TEXT,
  ADD COLUMN IF NOT EXISTS "companyPincode" TEXT,
  ADD COLUMN IF NOT EXISTS "gstRegistrationType" TEXT NOT NULL DEFAULT 'REGULAR',
  ADD COLUMN IF NOT EXISTS "defaultGstRate" DOUBLE PRECISION NOT NULL DEFAULT 18;
