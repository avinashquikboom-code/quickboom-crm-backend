-- AlterTable
ALTER TABLE "Employee"
  ADD COLUMN IF NOT EXISTS "posPasswordHash" TEXT,
  ADD COLUMN IF NOT EXISTS "posPasswordUpdatedAt" TIMESTAMP(3);
