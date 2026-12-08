-- Non-destructive migration: add Employee workMode & hybridOfficeDays
-- Existing employees remain IN_OFFICE by default to preserve geo-fence enforcement.
ALTER TABLE "Employee" ADD COLUMN IF NOT EXISTS "workMode" TEXT NOT NULL DEFAULT 'IN_OFFICE';
ALTER TABLE "Employee" ADD COLUMN IF NOT EXISTS "hybridOfficeDays" JSONB;
CREATE INDEX IF NOT EXISTS "Employee_workMode_idx" ON "Employee"("workMode");
