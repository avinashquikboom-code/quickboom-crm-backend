-- READ-ONLY review for migration 20261129100000_simplify_daily_targets.
-- Run against a safe copy of production BEFORE `prisma migrate deploy`:
--   psql "$REVIEW_DATABASE_URL" -f prisma/removal-review/telecaller-daily-targets-review.sql
-- Nothing here writes. Each section lists exactly what the migration will do.

\echo '== Overview of all assignments by period / recurrence / active =='
SELECT UPPER(COALESCE("periodType", 'DAILY')) AS period,
       UPPER(COALESCE("recurrence", 'RECURRING')) AS recurrence,
       "isActive", COUNT(*)
FROM "telecaller_target_assignments"
GROUP BY 1, 2, 3 ORDER BY 1, 2, 3;

\echo '== Step 1: active WEEKLY/MONTHLY rows that will be RETIRED (isActive=false) =='
SELECT a."id", a."customerId", a."employeeId", a."departmentId", a."metricKey", a."periodType",
       a."targetValue", a."effectiveDate", a."expiryDate"
FROM "telecaller_target_assignments" a
WHERE a."isActive" = true AND UPPER(COALESCE(a."periodType", 'DAILY')) <> 'DAILY'
ORDER BY a."customerId", a."id";

\echo '== Step 2: active ONE_TIME rows already over (IST) that will be DEACTIVATED =='
SELECT a."id", a."customerId", a."employeeId", a."departmentId", a."metricKey", a."targetValue",
       DATE((a."effectiveDate" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata') AS effective_ist,
       DATE((a."expiryDate" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata') AS expiry_ist
FROM "telecaller_target_assignments" a
WHERE a."isActive" = true
  AND UPPER(COALESCE(a."recurrence", 'RECURRING')) = 'ONE_TIME'
  AND DATE((COALESCE(a."expiryDate", a."effectiveDate") AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')
      < (NOW() AT TIME ZONE 'Asia/Kolkata')::date
ORDER BY a."customerId", a."id";

\echo '== Step 3: active ONE_TIME rows (today/future, no end date) pinned to their single day =='
SELECT a."id", a."customerId", a."employeeId", a."departmentId", a."metricKey", a."targetValue",
       DATE((a."effectiveDate" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata') AS only_day_ist
FROM "telecaller_target_assignments" a
WHERE a."isActive" = true
  AND UPPER(COALESCE(a."recurrence", 'RECURRING')) = 'ONE_TIME'
  AND a."expiryDate" IS NULL
  AND DATE((a."effectiveDate" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')
      >= (NOW() AT TIME ZONE 'Asia/Kolkata')::date
ORDER BY a."customerId", a."id";

\echo '== Untouched: active RECURRING daily rows (keep applying every working day) =='
SELECT COUNT(*) AS active_recurring_daily
FROM "telecaller_target_assignments"
WHERE "isActive" = true AND UPPER(COALESCE("periodType", 'DAILY')) = 'DAILY'
  AND UPPER(COALESCE("recurrence", 'RECURRING')) = 'RECURRING';

\echo '== Employees who will have NO active daily call target after migration (check these!) =='
SELECT e."id", e."customerId", e."employeeCode", e."firstName", e."lastName", e."departmentId"
FROM "Employee" e
WHERE e."status" = 'ACTIVE'
  AND EXISTS (SELECT 1 FROM "telecaller_target_assignments" x
              WHERE x."customerId" = e."customerId" AND x."isActive" = true
                AND (x."employeeId" = e."id" OR (x."employeeId" IS NULL AND x."departmentId" = e."departmentId")))
  AND NOT EXISTS (
    SELECT 1 FROM "telecaller_target_assignments" a
    WHERE a."customerId" = e."customerId" AND a."isActive" = true AND a."metricKey" = 'OUTGOING_CALLS'
      AND UPPER(COALESCE(a."periodType", 'DAILY')) = 'DAILY'
      AND (a."employeeId" = e."id" OR (a."employeeId" IS NULL AND a."departmentId" = e."departmentId"))
      AND NOT (UPPER(COALESCE(a."recurrence", 'RECURRING')) = 'ONE_TIME'
               AND DATE((COALESCE(a."expiryDate", a."effectiveDate") AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')
                   < (NOW() AT TIME ZONE 'Asia/Kolkata')::date))
ORDER BY e."customerId", e."id";

\echo '== Preserved (row counts must be identical before/after migrate) =='
SELECT 'target_histories' AS t, COUNT(*) FROM "telecaller_target_histories"
UNION ALL SELECT 'daily_snapshots', COUNT(*) FROM "daily_performance_snapshots"
UNION ALL SELECT 'reward_ledgers', COUNT(*) FROM "telecaller_reward_ledgers";
