-- Add multi-recipient support and deliveredAt/readAt tracking to POS proposals
ALTER TABLE "pos_proposals"
  ADD COLUMN IF NOT EXISTS "extraRecipients" JSONB;

ALTER TABLE "pos_proposal_deliveries"
  ADD COLUMN IF NOT EXISTS "recipientType" TEXT NOT NULL DEFAULT 'PRIMARY',
  ADD COLUMN IF NOT EXISTS "deliveredAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "readAt" TIMESTAMP(3);
