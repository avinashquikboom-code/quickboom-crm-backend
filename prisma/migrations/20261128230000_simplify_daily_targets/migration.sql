-- Simplify Telecaller Target Management to persistent Daily targets
-- 1. Deactivate any obsolete non-DAILY (WEEKLY/MONTHLY) active assignments without deleting history
UPDATE "telecaller_target_assignments"
SET "isActive" = false, "updatedAt" = NOW()
WHERE "isActive" = true AND UPPER("periodType") <> 'DAILY';

-- 2. Deactivate any expired ONE_TIME assignments from prior dates so they are not silently reactivated
UPDATE "telecaller_target_assignments"
SET "isActive" = false, "updatedAt" = NOW()
WHERE "isActive" = true
  AND UPPER("recurrence") = 'ONE_TIME'
  AND DATE("effectiveDate" AT TIME ZONE 'Asia/Kolkata') < DATE(NOW() AT TIME ZONE 'Asia/Kolkata');

-- 3. Convert remaining active DAILY assignments to persistent daily behavior
UPDATE "telecaller_target_assignments"
SET "recurrence" = 'RECURRING', "periodType" = 'DAILY', "updatedAt" = NOW()
WHERE "isActive" = true AND UPPER("periodType") = 'DAILY' AND UPPER("recurrence") <> 'RECURRING';
