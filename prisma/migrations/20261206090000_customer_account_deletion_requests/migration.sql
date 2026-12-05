-- Customer account deletion workflow (additive only: new enum + new table; no existing data touched).
CREATE TYPE "AccountDeletionStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'PROCESSING', 'COMPLETED', 'FAILED');

CREATE TABLE "customer_deletion_requests" (
  "id" SERIAL NOT NULL,
  "customerId" INTEGER,
  "requestedByUserId" INTEGER,
  "reason" TEXT,
  "status" "AccountDeletionStatus" NOT NULL DEFAULT 'PENDING',
  "reviewedBy" INTEGER,
  "reviewedByName" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "rejectionReason" TEXT,
  "approvedAt" TIMESTAMP(3),
  "completedAt" TIMESTAMP(3),
  "failureReason" TEXT,
  "currentStage" TEXT,
  "completedStages" JSONB,
  "stageLog" JSONB,
  "attemptCount" INTEGER NOT NULL DEFAULT 0,
  "lockedAt" TIMESTAMP(3),
  "customerSnapshot" JSONB,
  "impactSnapshot" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "customer_deletion_requests_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "customer_deletion_requests_customerId_idx" ON "customer_deletion_requests"("customerId");
CREATE INDEX "customer_deletion_requests_requestedByUserId_idx" ON "customer_deletion_requests"("requestedByUserId");
CREATE INDEX "customer_deletion_requests_status_createdAt_idx" ON "customer_deletion_requests"("status", "createdAt");
CREATE INDEX "customer_deletion_requests_createdAt_idx" ON "customer_deletion_requests"("createdAt");

-- At most one open (non-terminal) request per customer.
CREATE UNIQUE INDEX "customer_deletion_requests_one_open_per_customer"
  ON "customer_deletion_requests"("customerId")
  WHERE "status" IN ('PENDING', 'APPROVED', 'PROCESSING', 'FAILED');

ALTER TABLE "customer_deletion_requests"
  ADD CONSTRAINT "customer_deletion_requests_customerId_fkey"
  FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "customer_deletion_requests"
  ADD CONSTRAINT "customer_deletion_requests_requestedByUserId_fkey"
  FOREIGN KEY ("requestedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
