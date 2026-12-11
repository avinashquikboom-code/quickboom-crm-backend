-- Remove Company Admin Access
-- This migration:
--   1. Drops the companyAdminAccess column from Designation
--   2. Migrates any COMPANY_ADMIN enum values to CUSTOMER_ADMIN
--   3. Removes COMPANY_ADMIN from the RoleType PostgreSQL enum
--
-- SAFETY: Before running, check for existing COMPANY_ADMIN records:
--   SELECT * FROM "Role" WHERE type = 'COMPANY_ADMIN';
--   SELECT * FROM "UserRole" WHERE "roleId" IN (SELECT id FROM "Role" WHERE type = 'COMPANY_ADMIN');
--
-- If records exist, they will be migrated to CUSTOMER_ADMIN.
-- Review the affected records below before applying.

-- Step 1: Drop companyAdminAccess column from Designation
ALTER TABLE "Designation" DROP COLUMN IF EXISTS "companyAdminAccess";

-- Step 2: Migrate any existing COMPANY_ADMIN role records to CUSTOMER_ADMIN
-- This preserves user associations rather than deleting them
UPDATE "Role" SET type = 'CUSTOMER_ADMIN' WHERE type = 'COMPANY_ADMIN';

-- Step 3: Remove COMPANY_ADMIN from RoleType enum
-- PostgreSQL does not support ALTER TYPE ... DROP VALUE directly.
-- We must: create a new enum, cast columns, drop old, rename new.

-- 3a. Create replacement enum without COMPANY_ADMIN
CREATE TYPE "RoleType_new" AS ENUM (
  'SUPER_ADMIN',
  'CUSTOMER_ADMIN',
  'TENANT_ADMIN',
  'SALES_MANAGER',
  'SALES_EXECUTIVE',
  'SUPPORT_AGENT',
  'CUSTOM'
);

-- 3b. Alter all columns that use RoleType to use the new enum
ALTER TABLE "Role"
  ALTER COLUMN "type" TYPE "RoleType_new"
  USING ("type"::text::"RoleType_new");

-- 3c. Drop the old enum and rename the new one
DROP TYPE "RoleType";
ALTER TYPE "RoleType_new" RENAME TO "RoleType";
