-- One non-cancelled plan-generated activity per subscription.
--
-- Run scripts/audit-stale-plan-schedules.js --all --apply BEFORE deploying this migration.
-- If duplicates still exist, this migration stops with an error and changes nothing.
DO $$
DECLARE
  dup_count INTEGER;
BEGIN
  SELECT count(*) INTO dup_count FROM (
    SELECT 1
    FROM "Work"
    WHERE "generationKey" IS NOT NULL
      AND "subscriptionId" IS NOT NULL
      AND "status" <> 'CANCELLED'
    GROUP BY "subscriptionId", "generationKey"
    HAVING count(*) > 1
  ) d;
  IF dup_count > 0 THEN
    RAISE EXCEPTION 'Cannot add Work_subscriptionId_generationKey_active_key: % duplicate plan activity group(s) remain. Run: node scripts/audit-stale-plan-schedules.js --all --apply', dup_count;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "Work_subscriptionId_generationKey_active_key"
  ON "Work" ("subscriptionId", "generationKey")
  WHERE "generationKey" IS NOT NULL
    AND "subscriptionId" IS NOT NULL
    AND "status" <> 'CANCELLED';
