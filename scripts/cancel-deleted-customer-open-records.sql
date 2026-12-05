-- =====================================================================================
-- Cancel open operational records of SOFT-DELETED customers (one-off production cleanup)
-- =====================================================================================
-- SAFE BY DEFAULT: every run (preview or apply) ends with ROLLBACK. Nothing is committed.
-- Changing the final ROLLBACK to COMMIT requires a separate, explicit human approval.
--
-- Required psql variables (the script stops with an error if any is missing/invalid):
--   run_mode        'preview'  -> read-only report, no UPDATE statements are executed
--                   'apply'    -> runs the UPDATEs, verifies them, then ROLLBACK
--   scope           'single'   -> exactly one customer, given by customer_id
--                   'all'      -> every soft-deleted customer; expected_count is mandatory
--   customer_id     (scope=single) numeric customer id; must exist and already be soft-deleted
--   expected_count  (scope=all)   exact number of deleted customers you expect to match
--
-- Examples (run from the backend folder, DATABASE_URL = the database you intend to inspect):
--   psql "$DATABASE_URL" -v run_mode=preview -v scope=single -v customer_id=123 \
--        -f scripts/cancel-deleted-customer-open-records.sql
--   psql "$DATABASE_URL" -v run_mode=apply   -v scope=single -v customer_id=123 \
--        -f scripts/cancel-deleted-customer-open-records.sql
--   psql "$DATABASE_URL" -v run_mode=preview -v scope=all -v expected_count=4 \
--        -f scripts/cancel-deleted-customer-open-records.sql
--
-- NEVER touched: payments, invoices, refunds, audit logs, notifications, completed/approved
-- works, completed tasks, completed visits, completed schedules. Nothing is hard-deleted.
-- Requires migration 20261205183000_customer_recycle_bin (adds customers."isDeleted").
-- =====================================================================================

\set ON_ERROR_STOP on
\pset pager off

-- ---- parameter presence checks (before any database work) ----
\if :{?run_mode}
\else
  DO $$ BEGIN RAISE EXCEPTION 'pass -v run_mode=preview|apply'; END $$;
\endif
\if :{?scope}
\else
  DO $$ BEGIN RAISE EXCEPTION 'pass -v scope=single|all'; END $$;
\endif
\if :{?customer_id}
\else
  \set customer_id ''
\endif
\if :{?expected_count}
\else
  \set expected_count ''
\endif

BEGIN;

SELECT set_config('qb.run_mode',      :'run_mode',      true),
       set_config('qb.scope',         :'scope',         true),
       set_config('qb.customer_id',   :'customer_id',   true),
       set_config('qb.expected_count', :'expected_count', true);

-- ---- 1. validate parameters ----
DO $$
DECLARE
  m  text := current_setting('qb.run_mode');
  s  text := current_setting('qb.scope');
  cid text := current_setting('qb.customer_id');
  ec text := current_setting('qb.expected_count');
BEGIN
  IF m NOT IN ('preview', 'apply') THEN
    RAISE EXCEPTION 'run_mode must be preview or apply (got %)', m;
  END IF;
  IF s NOT IN ('single', 'all') THEN
    RAISE EXCEPTION 'scope must be single or all (got %)', s;
  END IF;
  IF s = 'single' AND cid !~ '^[0-9]+$' THEN
    RAISE EXCEPTION 'scope=single requires a numeric customer_id (got "%")', cid;
  END IF;
  IF s = 'all' AND ec !~ '^[0-9]+$' THEN
    RAISE EXCEPTION 'scope=all requires a numeric expected_count (got "%")', ec;
  END IF;
END $$;

-- ---- 2. the ONE shared customer selection used by preview AND apply ----
CREATE TEMP TABLE _sel ON COMMIT DROP AS
SELECT c.id,
       c.name,
       c."isDeleted",
       c."deletedAt",
       (c."isDeleted" = true OR c."deletedAt" IS NOT NULL) AS is_deleted
FROM customers c
WHERE (current_setting('qb.scope') = 'single' AND c.id = NULLIF(current_setting('qb.customer_id'), '')::int)
   OR (current_setting('qb.scope') = 'all'    AND (c."isDeleted" = true OR c."deletedAt" IS NOT NULL));

DO $$
DECLARE
  n int;
BEGIN
  SELECT count(*) INTO n FROM _sel;
  IF current_setting('qb.scope') = 'single' THEN
    IF n <> 1 THEN
      RAISE EXCEPTION 'customer % does not exist', current_setting('qb.customer_id');
    END IF;
    IF EXISTS (SELECT 1 FROM _sel WHERE NOT is_deleted) THEN
      RAISE EXCEPTION 'customer % is ACTIVE (not soft-deleted); refusing to touch it', current_setting('qb.customer_id');
    END IF;
  ELSE
    IF n = 0 THEN
      RAISE EXCEPTION 'no soft-deleted customers matched';
    END IF;
    IF n <> current_setting('qb.expected_count')::int THEN
      RAISE EXCEPTION 'matched % deleted customers but expected_count=%; aborting', n, current_setting('qb.expected_count');
    END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM _sel WHERE id = 1) THEN
    RAISE EXCEPTION 'customer 1 (platform company) is in the selection; refusing to continue';
  END IF;
END $$;

\echo
\echo '=== Selected deleted customers (shared by preview and apply) ==='
SELECT id, name, "isDeleted", "deletedAt" FROM _sel ORDER BY id;

-- ---- 3. target rows, computed once. Preview reports them, apply updates exactly these ids ----
CREATE TEMP TABLE _t_subs ON COMMIT DROP AS
SELECT x.id, x."customerId", x.status::text AS status
FROM customer_subscriptions x
WHERE x."customerId" IN (SELECT id FROM _sel)
  AND x."deletedAt" IS NULL
  AND x.status::text IN ('ACTIVE', 'TRIAL', 'PENDING', 'PAST_DUE');

CREATE TEMP TABLE _t_sched ON COMMIT DROP AS
SELECT x.id, x."customerId", x.status::text AS status
FROM monthly_schedules x
WHERE x."customerId" IN (SELECT id FROM _sel)
  AND x."deletedAt" IS NULL
  AND x.status::text IN ('PLANNED', 'IN_PROGRESS', 'OVERDUE');

-- Works: every non-terminal status. COMPLETED, APPROVED, CANCELLED are preserved.
CREATE TEMP TABLE _t_work ON COMMIT DROP AS
SELECT x.id, x."customerId", x.status::text AS status
FROM "Work" x
WHERE x."customerId" IN (SELECT id FROM _sel)
  AND x.status::text IN ('SCHEDULED', 'ASSIGNED', 'IN_PROGRESS', 'PROCESSING', 'SUBMITTED',
                         'CUSTOMER_REVIEW', 'REVISION_REQUESTED', 'UNDER_REVIEW', 'BLOCKED');

-- Tasks: only unstarted/in-flight work. SUBMITTED and UNDER_REVIEW tasks already carry
-- submitted proof awaiting review (history), and REJECTED/COMPLETED are outcomes, so they are kept.
CREATE TEMP TABLE _t_task ON COMMIT DROP AS
SELECT x.id, x."customerId", x.status::text AS status
FROM "Task" x
WHERE x."customerId" IN (SELECT id FROM _sel)
  AND x."deletedAt" IS NULL
  AND x.status::text IN ('PENDING', 'IN_PROGRESS', 'BLOCKED');

CREATE TEMP TABLE _t_visit ON COMMIT DROP AS
SELECT x.id, x."customerId", x.status::text AS status
FROM "Visit" x
WHERE x."customerId" IN (SELECT id FROM _sel)
  AND x.status::text IN ('SCHEDULED', 'IN_PROGRESS');

-- Users that belong to the selected customers (includes that customer's employee accounts).
-- Platform super admins are never selected.
CREATE TEMP TABLE _users_all ON COMMIT DROP AS
SELECT u.id, u."customerId", u."isActive", u."deletedAt",
       EXISTS (SELECT 1 FROM "UserRole" ur JOIN "Role" r ON r.id = ur."roleId"
               WHERE ur."userId" = u.id AND r.type::text = 'SUPER_ADMIN') AS is_super_admin
FROM "User" u
WHERE u."customerId" IN (SELECT id FROM _sel);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM _users_all WHERE is_super_admin) THEN
    RAISE EXCEPTION 'a SUPER_ADMIN user is linked to a selected customer; resolve manually, aborting';
  END IF;
END $$;

CREATE TEMP TABLE _t_users ON COMMIT DROP AS
SELECT id, "customerId" FROM _users_all
WHERE "isActive" = true OR "deletedAt" IS NULL;

-- Token targets come from the user set above (by customer), not from users' current state,
-- so the result does not depend on whether the user UPDATE has already run.
CREATE TEMP TABLE _t_tokens ON COMMIT DROP AS
SELECT t.id, t."userId"
FROM "RefreshToken" t
WHERE t."userId" IN (SELECT id FROM _users_all)
  AND t."isRevoked" = false;

-- ---- 4. snapshot of rows that must NOT change (protected + other customers) ----
CREATE TEMP TABLE _snap ON COMMIT DROP AS
SELECT 'work_protected' AS k, count(*)::bigint AS n FROM "Work"
  WHERE "customerId" IN (SELECT id FROM _sel) AND status::text IN ('COMPLETED', 'APPROVED')
UNION ALL SELECT 'task_protected', count(*) FROM "Task"
  WHERE "customerId" IN (SELECT id FROM _sel) AND status::text IN ('COMPLETED', 'SUBMITTED', 'UNDER_REVIEW', 'REJECTED')
UNION ALL SELECT 'visit_protected', count(*) FROM "Visit"
  WHERE "customerId" IN (SELECT id FROM _sel) AND status::text = 'COMPLETED'
UNION ALL SELECT 'sched_protected', count(*) FROM monthly_schedules
  WHERE "customerId" IN (SELECT id FROM _sel) AND status::text = 'COMPLETED'
UNION ALL SELECT 'other_subs_canceled', count(*) FROM customer_subscriptions
  WHERE "customerId" NOT IN (SELECT id FROM _sel) AND status::text = 'CANCELED'
UNION ALL SELECT 'other_sched_cancelled', count(*) FROM monthly_schedules
  WHERE "customerId" NOT IN (SELECT id FROM _sel) AND status::text = 'CANCELLED'
UNION ALL SELECT 'other_work_cancelled', count(*) FROM "Work"
  WHERE "customerId" NOT IN (SELECT id FROM _sel) AND status::text = 'CANCELLED'
UNION ALL SELECT 'other_task_cancelled', count(*) FROM "Task"
  WHERE "customerId" NOT IN (SELECT id FROM _sel) AND status::text = 'CANCELLED'
UNION ALL SELECT 'other_visit_cancelled', count(*) FROM "Visit"
  WHERE "customerId" NOT IN (SELECT id FROM _sel) AND status::text = 'CANCELLED'
UNION ALL SELECT 'other_users_inactive', count(*) FROM "User"
  WHERE ("customerId" IS NULL OR "customerId" NOT IN (SELECT id FROM _sel)) AND "isActive" = false
UNION ALL SELECT 'other_tokens_revoked', count(*) FROM "RefreshToken"
  WHERE "userId" NOT IN (SELECT id FROM _users_all) AND "isRevoked" = true;

-- ---- 5. PREVIEW REPORT (read-only; same selection and target tables the apply step uses) ----
\echo
\echo '=== Preview: per-customer impact ==='
SELECT s.id AS customer_id,
       s.name,
       CASE WHEN s."isDeleted" THEN 'isDeleted=true' ELSE 'isDeleted=false' END
         || CASE WHEN s."deletedAt" IS NOT NULL THEN ', deletedAt=' || s."deletedAt"::text ELSE '' END AS deleted_status,
       (SELECT count(*) FROM _t_subs  x WHERE x."customerId" = s.id) AS open_subscriptions,
       (SELECT count(*) FROM _t_sched x WHERE x."customerId" = s.id) AS open_schedules,
       (SELECT coalesce(string_agg(q.status || ':' || q.n, ', ' ORDER BY q.status), '-')
          FROM (SELECT status, count(*) AS n FROM _t_work x WHERE x."customerId" = s.id GROUP BY status) q) AS open_works_by_status,
       (SELECT coalesce(string_agg(q.status || ':' || q.n, ', ' ORDER BY q.status), '-')
          FROM (SELECT status, count(*) AS n FROM _t_task x WHERE x."customerId" = s.id GROUP BY status) q) AS open_tasks_by_status,
       (SELECT count(*) FROM _t_visit x WHERE x."customerId" = s.id) AS open_visits,
       (SELECT count(*) FROM _t_users x WHERE x."customerId" = s.id) AS users_to_deactivate,
       (SELECT count(*) FROM _t_tokens t JOIN _users_all u ON u.id = t."userId" WHERE u."customerId" = s.id) AS tokens_to_revoke
FROM _sel s
ORDER BY s.id;

\echo
\echo '=== Preview: totals ==='
SELECT 'subscriptions' AS item, count(*) AS rows_to_change FROM _t_subs
UNION ALL SELECT 'monthly_schedules', count(*) FROM _t_sched
UNION ALL SELECT 'works',             count(*) FROM _t_work
UNION ALL SELECT 'tasks',             count(*) FROM _t_task
UNION ALL SELECT 'visits',            count(*) FROM _t_visit
UNION ALL SELECT 'users',             count(*) FROM _t_users
UNION ALL SELECT 'refresh_tokens',    count(*) FROM _t_tokens;

-- ---- 6. APPLY (skipped unless run_mode=apply) ----
SELECT (:'run_mode' = 'apply') AS is_apply \gset
\if :is_apply

CREATE TEMP TABLE _applied (item text, n bigint, ids text) ON COMMIT DROP;

WITH u AS (
  UPDATE customer_subscriptions x
     SET status = 'CANCELED', "autoRenew" = false, "updatedAt" = now()
   WHERE x.id IN (SELECT id FROM _t_subs)
     AND x."customerId" IN (SELECT id FROM _sel)
     AND x."deletedAt" IS NULL
     AND x.status::text IN ('ACTIVE', 'TRIAL', 'PENDING', 'PAST_DUE')
  RETURNING x.id)
INSERT INTO _applied SELECT 'subscriptions', count(*), string_agg(id::text, ',' ORDER BY id) FROM u;

WITH u AS (
  UPDATE monthly_schedules x
     SET status = 'CANCELLED', "updatedAt" = now()
   WHERE x.id IN (SELECT id FROM _t_sched)
     AND x."customerId" IN (SELECT id FROM _sel)
     AND x."deletedAt" IS NULL
     AND x.status::text IN ('PLANNED', 'IN_PROGRESS', 'OVERDUE')
  RETURNING x.id)
INSERT INTO _applied SELECT 'monthly_schedules', count(*), string_agg(id::text, ',' ORDER BY id) FROM u;

WITH u AS (
  UPDATE "Work" x
     SET status = 'CANCELLED', "updatedAt" = now()
   WHERE x.id IN (SELECT id FROM _t_work)
     AND x."customerId" IN (SELECT id FROM _sel)
     AND x.status::text IN ('SCHEDULED', 'ASSIGNED', 'IN_PROGRESS', 'PROCESSING', 'SUBMITTED',
                            'CUSTOMER_REVIEW', 'REVISION_REQUESTED', 'UNDER_REVIEW', 'BLOCKED')
  RETURNING x.id)
INSERT INTO _applied SELECT 'works', count(*), string_agg(id::text, ',' ORDER BY id) FROM u;

WITH u AS (
  UPDATE "Task" x
     SET status = 'CANCELLED', "updatedAt" = now()
   WHERE x.id IN (SELECT id FROM _t_task)
     AND x."customerId" IN (SELECT id FROM _sel)
     AND x."deletedAt" IS NULL
     AND x.status::text IN ('PENDING', 'IN_PROGRESS', 'BLOCKED')
  RETURNING x.id)
INSERT INTO _applied SELECT 'tasks', count(*), string_agg(id::text, ',' ORDER BY id) FROM u;

WITH u AS (
  UPDATE "Visit" x
     SET status = 'CANCELLED', "updatedAt" = now()
   WHERE x.id IN (SELECT id FROM _t_visit)
     AND x."customerId" IN (SELECT id FROM _sel)
     AND x.status::text IN ('SCHEDULED', 'IN_PROGRESS')
  RETURNING x.id)
INSERT INTO _applied SELECT 'visits', count(*), string_agg(id::text, ',' ORDER BY id) FROM u;

-- Deactivate (never delete) the selected customers' own users. Same convention as the app:
-- isActive=false and deletedAt set; an existing deletedAt is kept.
WITH u AS (
  UPDATE "User" x
     SET "isActive" = false, "deletedAt" = COALESCE(x."deletedAt", now()), "updatedAt" = now()
   WHERE x.id IN (SELECT id FROM _t_users)
     AND x."customerId" IN (SELECT id FROM _sel)
  RETURNING x.id)
INSERT INTO _applied SELECT 'users', count(*), string_agg(id::text, ',' ORDER BY id) FROM u;

WITH u AS (
  UPDATE "RefreshToken" x
     SET "isRevoked" = true
   WHERE x.id IN (SELECT id FROM _t_tokens)
     AND x."userId" IN (SELECT id FROM _users_all)
     AND x."isRevoked" = false
  RETURNING x.id)
INSERT INTO _applied SELECT 'refresh_tokens', count(*), string_agg(id::text, ',' ORDER BY id) FROM u;

-- ---- 7. post-conditions: abort (and therefore roll back) on anything unexpected ----
DO $$
DECLARE
  bad text;
BEGIN
  -- every targeted row was updated, no more and no fewer
  SELECT string_agg(a.item, ', ') INTO bad
  FROM _applied a
  JOIN (SELECT 'subscriptions' AS item, count(*) AS n FROM _t_subs
        UNION ALL SELECT 'monthly_schedules', count(*) FROM _t_sched
        UNION ALL SELECT 'works',             count(*) FROM _t_work
        UNION ALL SELECT 'tasks',             count(*) FROM _t_task
        UNION ALL SELECT 'visits',            count(*) FROM _t_visit
        UNION ALL SELECT 'users',             count(*) FROM _t_users
        UNION ALL SELECT 'refresh_tokens',    count(*) FROM _t_tokens) p USING (item)
  WHERE a.n <> p.n;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'updated row count differs from preview for: %', bad;
  END IF;

  -- nothing open is left for the selected customers
  IF EXISTS (SELECT 1 FROM customer_subscriptions WHERE "customerId" IN (SELECT id FROM _sel) AND "deletedAt" IS NULL AND status::text IN ('ACTIVE','TRIAL','PENDING','PAST_DUE'))
  OR EXISTS (SELECT 1 FROM monthly_schedules WHERE "customerId" IN (SELECT id FROM _sel) AND "deletedAt" IS NULL AND status::text IN ('PLANNED','IN_PROGRESS','OVERDUE'))
  OR EXISTS (SELECT 1 FROM "Work" WHERE "customerId" IN (SELECT id FROM _sel) AND status::text IN ('SCHEDULED','ASSIGNED','IN_PROGRESS','PROCESSING','SUBMITTED','CUSTOMER_REVIEW','REVISION_REQUESTED','UNDER_REVIEW','BLOCKED'))
  OR EXISTS (SELECT 1 FROM "Task" WHERE "customerId" IN (SELECT id FROM _sel) AND "deletedAt" IS NULL AND status::text IN ('PENDING','IN_PROGRESS','BLOCKED'))
  OR EXISTS (SELECT 1 FROM "Visit" WHERE "customerId" IN (SELECT id FROM _sel) AND status::text IN ('SCHEDULED','IN_PROGRESS'))
  OR EXISTS (SELECT 1 FROM "User" WHERE "customerId" IN (SELECT id FROM _sel) AND "isActive" = true)
  OR EXISTS (SELECT 1 FROM "RefreshToken" WHERE "userId" IN (SELECT id FROM _users_all) AND "isRevoked" = false) THEN
    RAISE EXCEPTION 'open records remain for the selected customers after the updates';
  END IF;

  -- protected rows and other customers' rows are unchanged
  IF EXISTS (
    SELECT 1 FROM _snap s
    JOIN (
      SELECT 'work_protected' AS k, count(*)::bigint AS n FROM "Work"
        WHERE "customerId" IN (SELECT id FROM _sel) AND status::text IN ('COMPLETED', 'APPROVED')
      UNION ALL SELECT 'task_protected', count(*) FROM "Task"
        WHERE "customerId" IN (SELECT id FROM _sel) AND status::text IN ('COMPLETED', 'SUBMITTED', 'UNDER_REVIEW', 'REJECTED')
      UNION ALL SELECT 'visit_protected', count(*) FROM "Visit"
        WHERE "customerId" IN (SELECT id FROM _sel) AND status::text = 'COMPLETED'
      UNION ALL SELECT 'sched_protected', count(*) FROM monthly_schedules
        WHERE "customerId" IN (SELECT id FROM _sel) AND status::text = 'COMPLETED'
      UNION ALL SELECT 'other_subs_canceled', count(*) FROM customer_subscriptions
        WHERE "customerId" NOT IN (SELECT id FROM _sel) AND status::text = 'CANCELED'
      UNION ALL SELECT 'other_sched_cancelled', count(*) FROM monthly_schedules
        WHERE "customerId" NOT IN (SELECT id FROM _sel) AND status::text = 'CANCELLED'
      UNION ALL SELECT 'other_work_cancelled', count(*) FROM "Work"
        WHERE "customerId" NOT IN (SELECT id FROM _sel) AND status::text = 'CANCELLED'
      UNION ALL SELECT 'other_task_cancelled', count(*) FROM "Task"
        WHERE "customerId" NOT IN (SELECT id FROM _sel) AND status::text = 'CANCELLED'
      UNION ALL SELECT 'other_visit_cancelled', count(*) FROM "Visit"
        WHERE "customerId" NOT IN (SELECT id FROM _sel) AND status::text = 'CANCELLED'
      UNION ALL SELECT 'other_users_inactive', count(*) FROM "User"
        WHERE ("customerId" IS NULL OR "customerId" NOT IN (SELECT id FROM _sel)) AND "isActive" = false
      UNION ALL SELECT 'other_tokens_revoked', count(*) FROM "RefreshToken"
        WHERE "userId" NOT IN (SELECT id FROM _users_all) AND "isRevoked" = true
    ) after USING (k)
    WHERE s.n <> after.n
  ) THEN
    RAISE EXCEPTION 'protected or other-customer rows changed; aborting';
  END IF;
END $$;

\echo
\echo '=== Apply result (rows actually updated, with ids) ==='
SELECT item, n AS rows_updated, ids FROM _applied ORDER BY item;

\echo
\echo '=== Affected customer ids ==='
SELECT DISTINCT cid AS affected_customer_id FROM (
  SELECT "customerId" AS cid FROM _t_subs  UNION ALL SELECT "customerId" FROM _t_sched
  UNION ALL SELECT "customerId" FROM _t_work UNION ALL SELECT "customerId" FROM _t_task
  UNION ALL SELECT "customerId" FROM _t_visit UNION ALL SELECT "customerId" FROM _t_users) z
ORDER BY 1;

\else
\echo
\echo 'run_mode=preview: no UPDATE statements were executed.'
\endif

-- =====================================================================================
-- DEFAULT: ROLLBACK. Do not change to COMMIT without a separate explicit human approval.
-- =====================================================================================
ROLLBACK;
