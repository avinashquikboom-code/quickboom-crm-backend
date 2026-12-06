-- Store immutable subscription plan snapshot on POS proposal items
ALTER TABLE "pos_proposal_items"
  ADD COLUMN IF NOT EXISTS "planSnapshot" JSONB;
