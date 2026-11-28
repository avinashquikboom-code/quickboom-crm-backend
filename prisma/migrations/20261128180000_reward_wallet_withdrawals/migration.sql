-- AlterTable: telecaller_target_policies
ALTER TABLE "telecaller_target_policies"
  ADD COLUMN IF NOT EXISTS "minWithdrawalAmount" DOUBLE PRECISION NOT NULL DEFAULT 100,
  ADD COLUMN IF NOT EXISTS "maxWithdrawalAmount" DOUBLE PRECISION NOT NULL DEFAULT 50000,
  ADD COLUMN IF NOT EXISTS "withdrawalTerms" TEXT;

-- CreateTable: reward_withdrawal_requests
CREATE TABLE IF NOT EXISTS "reward_withdrawal_requests" (
  "id" SERIAL NOT NULL,
  "requestCode" TEXT NOT NULL,
  "customerId" INTEGER NOT NULL,
  "employeeId" INTEGER NOT NULL,
  "amount" DOUBLE PRECISION NOT NULL,
  "equivalentPoints" INTEGER NOT NULL DEFAULT 0,
  "pointsPerRupee" DOUBLE PRECISION NOT NULL DEFAULT 10,
  "paymentMethod" TEXT NOT NULL DEFAULT 'BANK_TRANSFER',
  "bankAccountDetails" JSONB,
  "upiId" TEXT,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "adminRemarks" TEXT,
  "rejectionReason" TEXT,
  "paymentReference" TEXT,
  "idempotencyKey" TEXT,
  "approvedById" INTEGER,
  "approvedAt" TIMESTAMP(3),
  "paidById" INTEGER,
  "paidAt" TIMESTAMP(3),
  "rejectedById" INTEGER,
  "rejectedAt" TIMESTAMP(3),
  "cancelledAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "reward_withdrawal_requests_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "reward_withdrawal_requests_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "reward_withdrawal_requests_requestCode_key"
  ON "reward_withdrawal_requests"("requestCode");
CREATE UNIQUE INDEX IF NOT EXISTS "reward_withdrawal_requests_idempotencyKey_key"
  ON "reward_withdrawal_requests"("idempotencyKey");
CREATE INDEX IF NOT EXISTS "reward_withdrawal_requests_customerId_status_createdAt_idx"
  ON "reward_withdrawal_requests"("customerId", "status", "createdAt");
CREATE INDEX IF NOT EXISTS "reward_withdrawal_requests_customerId_employeeId_status_idx"
  ON "reward_withdrawal_requests"("customerId", "employeeId", "status");

-- CreateTable: reward_wallet_transactions
CREATE TABLE IF NOT EXISTS "reward_wallet_transactions" (
  "id" SERIAL NOT NULL,
  "customerId" INTEGER NOT NULL,
  "employeeId" INTEGER NOT NULL,
  "type" TEXT NOT NULL,
  "amount" DOUBLE PRECISION NOT NULL,
  "points" INTEGER NOT NULL DEFAULT 0,
  "balanceAfter" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "referenceType" TEXT,
  "referenceId" INTEGER,
  "withdrawalRequestId" INTEGER,
  "description" TEXT NOT NULL,
  "actorId" INTEGER,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "reward_wallet_transactions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "reward_wallet_transactions_withdrawalRequestId_fkey" FOREIGN KEY ("withdrawalRequestId") REFERENCES "reward_withdrawal_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "reward_wallet_transactions_customerId_employeeId_createdAt_idx"
  ON "reward_wallet_transactions"("customerId", "employeeId", "createdAt");
CREATE INDEX IF NOT EXISTS "reward_wallet_transactions_withdrawalRequestId_idx"
  ON "reward_wallet_transactions"("withdrawalRequestId");
