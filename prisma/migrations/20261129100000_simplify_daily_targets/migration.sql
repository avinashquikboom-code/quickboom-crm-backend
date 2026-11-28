-- Telecaller targets become daily-only and persistent (apply every working day
-- from effectiveDate until changed, deactivated or expiryDate).
--
-- Data-only and backward compatible: "periodType" and "recurrence" columns are
-- KEPT (deprecated, no longer read by the resolver) so API instances and app
-- builds still running during the rollout keep working. Drop them in a later
-- release once no client sends them.
--
-- Nothing is deleted or reactivated. Every row changed here gets an audit row in
-- telecaller_target_histories. Snapshots, reward ledgers, wallet and payroll
-- tables are not touched.
--
-- Review first: prisma/removal-review/telecaller-daily-targets-review.sql
--
-- Timestamps are TIMESTAMP(3) holding UTC, so IST dates are taken with
--   ("col" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata'.

BEGIN;

-- 1. Retire active WEEKLY / MONTHLY assignments. They are NOT converted to daily
--    targets (that would reinterpret a weekly number as a per-day number).
INSERT INTO "telecaller_target_histories"
  ("assignmentId", "customerId", "changedById", "action", "previousData", "newData", "reason", "createdAt")
SELECT a."id", a."customerId", NULL, 'DEACTIVATED',
       to_jsonb(a), to_jsonb(a) || jsonb_build_object('isActive', false),
       'Migration: weekly/monthly targets retired (targets are daily-only)', NOW()
FROM "telecaller_target_assignments" a
WHERE a."isActive" = true AND UPPER(COALESCE(a."periodType", 'DAILY')) <> 'DAILY';

UPDATE "telecaller_target_assignments"
SET "isActive" = false, "updatedAt" = NOW()
WHERE "isActive" = true AND UPPER(COALESCE("periodType", 'DAILY')) <> 'DAILY';

-- 2. Deactivate ONE_TIME daily assignments whose last day (expiryDate, or the
--    effective day itself) is before today in IST. Multi-day ONE_TIME ranges
--    that are still running are left active.
INSERT INTO "telecaller_target_histories"
  ("assignmentId", "customerId", "changedById", "action", "previousData", "newData", "reason", "createdAt")
SELECT a."id", a."customerId", NULL, 'DEACTIVATED',
       to_jsonb(a), to_jsonb(a) || jsonb_build_object('isActive', false),
       'Migration: expired one-time target closed (targets are daily-only)', NOW()
FROM "telecaller_target_assignments" a
WHERE a."isActive" = true
  AND UPPER(COALESCE(a."recurrence", 'RECURRING')) = 'ONE_TIME'
  AND DATE((COALESCE(a."expiryDate", a."effectiveDate") AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')
      < (NOW() AT TIME ZONE 'Asia/Kolkata')::date;

UPDATE "telecaller_target_assignments"
SET "isActive" = false, "updatedAt" = NOW()
WHERE "isActive" = true
  AND UPPER(COALESCE("recurrence", 'RECURRING')) = 'ONE_TIME'
  AND DATE((COALESCE("expiryDate", "effectiveDate") AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')
      < (NOW() AT TIME ZONE 'Asia/Kolkata')::date;

-- 3. Remaining (today/future) ONE_TIME assignments without an end date keep
--    their meaning — that single day — by getting expiryDate = end of their
--    effective IST day. They are not turned into permanent targets.
INSERT INTO "telecaller_target_histories"
  ("assignmentId", "customerId", "changedById", "action", "previousData", "newData", "reason", "createdAt")
SELECT a."id", a."customerId", NULL, 'UPDATED',
       to_jsonb(a),
       to_jsonb(a) || jsonb_build_object('expiryDate',
         (((DATE((a."effectiveDate" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata') + 1)::timestamp
           AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'UTC') - INTERVAL '1 millisecond'),
       'Migration: one-time target pinned to its single day (targets are daily-only)', NOW()
FROM "telecaller_target_assignments" a
WHERE a."isActive" = true
  AND UPPER(COALESCE(a."recurrence", 'RECURRING')) = 'ONE_TIME'
  AND a."expiryDate" IS NULL;

UPDATE "telecaller_target_assignments"
SET "expiryDate" = (((DATE(("effectiveDate" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata') + 1)::timestamp
                     AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'UTC') - INTERVAL '1 millisecond',
    "updatedAt" = NOW()
WHERE "isActive" = true
  AND UPPER(COALESCE("recurrence", 'RECURRING')) = 'ONE_TIME'
  AND "expiryDate" IS NULL;

-- 4. Active RECURRING daily assignments already persist; nothing to change.

COMMIT;
