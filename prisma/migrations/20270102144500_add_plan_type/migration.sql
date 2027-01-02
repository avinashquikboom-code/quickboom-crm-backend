-- Safe additive forward migration to persist Subscription Plan type (STANDARD | CUSTOMIZED)
ALTER TABLE "Plan"
  ADD COLUMN IF NOT EXISTS "planType" TEXT NOT NULL DEFAULT 'STANDARD';
