-- Add soft-delete metadata and permanent deletion tombstone fields to Customer
ALTER TABLE "Customer"
  ADD COLUMN IF NOT EXISTS "isDeleted" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "deletedById" INTEGER,
  ADD COLUMN IF NOT EXISTS "deletedByName" TEXT,
  ADD COLUMN IF NOT EXISTS "deletionReason" TEXT,
  ADD COLUMN IF NOT EXISTS "permanentlyDeletedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "permanentlyDeletedById" INTEGER,
  ADD COLUMN IF NOT EXISTS "permanentlyDeletedByName" TEXT;

-- Backfill isDeleted for any existing soft-deleted Customer records
UPDATE "Customer"
SET "isDeleted" = true,
    "isActive" = false
WHERE "deletedAt" IS NOT NULL
  AND "isDeleted" = false;

CREATE INDEX IF NOT EXISTS "Customer_isDeleted_deletedAt_idx"
  ON "Customer" ("isDeleted", "deletedAt");
