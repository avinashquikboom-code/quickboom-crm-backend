ALTER TABLE "commissions"
  ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "deletedById" INTEGER,
  ADD COLUMN IF NOT EXISTS "deletionReason" TEXT;

CREATE INDEX IF NOT EXISTS "commissions_deletedAt_idx" ON "commissions"("deletedAt");
