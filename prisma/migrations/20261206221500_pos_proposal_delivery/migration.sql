-- Add pdfStorageKey to pos_proposals and create pos_proposal_deliveries table
ALTER TABLE "pos_proposals"
  ADD COLUMN IF NOT EXISTS "pdfStorageKey" TEXT;

CREATE TABLE IF NOT EXISTS "pos_proposal_deliveries" (
  "id" SERIAL NOT NULL,
  "proposalId" INTEGER NOT NULL,
  "channel" TEXT NOT NULL,
  "recipient" TEXT NOT NULL,
  "providerMessageId" TEXT,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "errorMessage" TEXT,
  "idempotencyKey" TEXT,
  "sentAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "pos_proposal_deliveries_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "pos_proposal_deliveries_idempotencyKey_key" UNIQUE ("idempotencyKey"),
  CONSTRAINT "pos_proposal_deliveries_proposalId_fkey" FOREIGN KEY ("proposalId") REFERENCES "pos_proposals"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "pos_proposal_deliveries_proposalId_channel_idx" ON "pos_proposal_deliveries"("proposalId", "channel");
CREATE INDEX IF NOT EXISTS "pos_proposal_deliveries_providerMessageId_idx" ON "pos_proposal_deliveries"("providerMessageId");
