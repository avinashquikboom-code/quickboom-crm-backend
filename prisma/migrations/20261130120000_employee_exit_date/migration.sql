-- Last working day for employees who resign or are relieved mid-month.
-- Nullable and additive: existing employees are unaffected.
ALTER TABLE "Employee" ADD COLUMN IF NOT EXISTS "exitDate" TIMESTAMP(3);
