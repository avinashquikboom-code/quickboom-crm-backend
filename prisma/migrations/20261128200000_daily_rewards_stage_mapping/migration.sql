-- Daily Call Rewards: per-company CRM stage mapping, percent-of-target slabs, end-of-day finalisation.

ALTER TABLE "telecaller_target_policies"
  ADD COLUMN IF NOT EXISTS "connectedStageId" INTEGER,
  ADD COLUMN IF NOT EXISTS "inquiryStageId" INTEGER,
  ADD COLUMN IF NOT EXISTS "visitStageId" INTEGER;

ALTER TABLE "telecaller_reward_slabs"
  ADD COLUMN IF NOT EXISTS "thresholdPct" DOUBLE PRECISION;

ALTER TABLE "daily_performance_snapshots"
  ADD COLUMN IF NOT EXISTS "finalizedAt" TIMESTAMP(3);

-- Freeze records of days that are already over, so the new rules never rewrite history.
-- Only the new column is written.
UPDATE "daily_performance_snapshots"
  SET "finalizedAt" = "updatedAt"
  WHERE "finalizedAt" IS NULL
    AND "businessDate" < to_char(now() AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD');
