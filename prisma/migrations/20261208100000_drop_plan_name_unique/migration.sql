-- Allow multiple subscription plans to share the same name.
-- Plan.code stays unique (Plan_code_key); plans are distinguished by their auto-generated code.
-- Non-destructive: only the unique index is removed; no rows or columns are changed.
DROP INDEX IF EXISTS "Plan_name_key";
