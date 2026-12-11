-- Remove Company Admin Access
-- This migration:
--   1. Drops the companyAdminAccess column from Designation
--   2. Migrates any COMPANY_ADMIN enum values to CUSTOMER_ADMIN
--   3. Removes COMPANY_ADMIN from the RoleType PostgreSQL enum
--
-- Uses dynamic SQL (DO block) to discover ALL columns referencing the
-- RoleType enum via pg_attribute / pg_type, ensuring no default or
-- dependency is missed — the root cause of the previous P3018 / 42804
-- failure.

-- Step 1: Drop companyAdminAccess column from Designation
ALTER TABLE "Designation" DROP COLUMN IF EXISTS "companyAdminAccess";

-- Step 2: Migrate any existing COMPANY_ADMIN role records to CUSTOMER_ADMIN
UPDATE "Role" SET "type" = 'CUSTOMER_ADMIN' WHERE "type"::text = 'COMPANY_ADMIN';

-- Step 3: Safely swap the RoleType enum to remove COMPANY_ADMIN
DO $$
DECLARE
    _rec record;
BEGIN
    -- 3a. Clean up any leftover "RoleType_new" from a previous failed attempt.
    --     If a prior run created it before the transaction rolled back (or ran
    --     outside a transaction), we must revert any columns already converted
    --     and then drop the stale type.
    IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'RoleType_new') THEN
        FOR _rec IN
            SELECT n.nspname AS s, c.relname AS t, a.attname AS col
            FROM pg_attribute a
            JOIN pg_class c    ON a.attrelid = c.oid
            JOIN pg_namespace n ON c.relnamespace = n.oid
            JOIN pg_type tp    ON a.atttypid = tp.oid
            WHERE tp.typname = 'RoleType_new'
              AND a.attnum > 0 AND NOT a.attisdropped
        LOOP
            IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'RoleType') THEN
                EXECUTE format(
                    'ALTER TABLE %I.%I ALTER COLUMN %I TYPE "RoleType" USING (%I::text::"RoleType")',
                    _rec.s, _rec.t, _rec.col, _rec.col);
            END IF;
        END LOOP;
        DROP TYPE "RoleType_new";
    END IF;

    -- 3b. Drop defaults on EVERY column that still uses "RoleType".
    --     PostgreSQL's ALTER COLUMN … TYPE … USING casts data values but NOT the
    --     default expression — a remaining default typed as the old enum causes
    --     error 42804 regardless of the USING clause.
    FOR _rec IN
        SELECT n.nspname AS s, c.relname AS t, a.attname AS col
        FROM pg_attribute a
        JOIN pg_class c     ON a.attrelid = c.oid
        JOIN pg_namespace n ON c.relnamespace = n.oid
        JOIN pg_type tp     ON a.atttypid = tp.oid
        JOIN pg_attrdef d   ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE tp.typname = 'RoleType'
          AND a.attnum > 0 AND NOT a.attisdropped
    LOOP
        EXECUTE format('ALTER TABLE %I.%I ALTER COLUMN %I DROP DEFAULT',
            _rec.s, _rec.t, _rec.col);
    END LOOP;

    -- 3c. Create the replacement enum (without COMPANY_ADMIN)
    CREATE TYPE "RoleType_new" AS ENUM (
        'SUPER_ADMIN',
        'CUSTOMER_ADMIN',
        'TENANT_ADMIN',
        'SALES_MANAGER',
        'SALES_EXECUTIVE',
        'SUPPORT_AGENT',
        'CUSTOM'
    );

    -- 3d. Convert EVERY column that uses the old "RoleType" to the new enum.
    FOR _rec IN
        SELECT n.nspname AS s, c.relname AS t, a.attname AS col
        FROM pg_attribute a
        JOIN pg_class c     ON a.attrelid = c.oid
        JOIN pg_namespace n ON c.relnamespace = n.oid
        JOIN pg_type tp     ON a.atttypid = tp.oid
        WHERE tp.typname = 'RoleType'
          AND a.attnum > 0 AND NOT a.attisdropped
    LOOP
        EXECUTE format(
            'ALTER TABLE %I.%I ALTER COLUMN %I TYPE "RoleType_new" USING (%I::text::"RoleType_new")',
            _rec.s, _rec.t, _rec.col, _rec.col);
    END LOOP;

    -- 3e. Drop the old enum and rename the new one
    DROP TYPE "RoleType";
    ALTER TYPE "RoleType_new" RENAME TO "RoleType";

    -- 3f. Restore the default on Role.type
    ALTER TABLE "Role" ALTER COLUMN "type" SET DEFAULT 'CUSTOM'::"RoleType";
END $$;
