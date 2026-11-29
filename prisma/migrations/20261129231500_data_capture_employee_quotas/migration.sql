-- Add requestId for idempotent DataCaptureJob retries
ALTER TABLE "DataCaptureJob" ADD COLUMN IF NOT EXISTS "requestId" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "DataCaptureJob_customerId_requestId_key" ON "DataCaptureJob"("customerId", "requestId");

-- Create employee-wise Data Capture quota table
CREATE TABLE IF NOT EXISTS "data_capture_employee_quotas" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "employeeId" INTEGER NOT NULL,
    "assignedQuota" INTEGER NOT NULL DEFAULT 1000,
    "usedQuota" INTEGER NOT NULL DEFAULT 0,
    "lastResetAt" TIMESTAMP(3),
    "updatedById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "data_capture_employee_quotas_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "data_capture_employee_quotas_employeeId_key" ON "data_capture_employee_quotas"("employeeId");
CREATE UNIQUE INDEX IF NOT EXISTS "data_capture_employee_quotas_customerId_employeeId_key" ON "data_capture_employee_quotas"("customerId", "employeeId");
CREATE INDEX IF NOT EXISTS "data_capture_employee_quotas_customerId_idx" ON "data_capture_employee_quotas"("customerId");
CREATE INDEX IF NOT EXISTS "data_capture_employee_quotas_employeeId_idx" ON "data_capture_employee_quotas"("employeeId");

DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'data_capture_employee_quotas_customerId_fkey'
    ) THEN
        ALTER TABLE "data_capture_employee_quotas"
            ADD CONSTRAINT "data_capture_employee_quotas_customerId_fkey"
            FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'data_capture_employee_quotas_employeeId_fkey'
    ) THEN
        ALTER TABLE "data_capture_employee_quotas"
            ADD CONSTRAINT "data_capture_employee_quotas_employeeId_fkey"
            FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

-- Create Data Capture quota audit history table
CREATE TABLE IF NOT EXISTS "data_capture_quota_histories" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "employeeId" INTEGER NOT NULL,
    "quotaId" INTEGER,
    "action" TEXT NOT NULL,
    "previousQuota" INTEGER NOT NULL,
    "newQuota" INTEGER NOT NULL,
    "previousUsed" INTEGER NOT NULL,
    "newUsed" INTEGER NOT NULL,
    "delta" INTEGER NOT NULL DEFAULT 0,
    "reason" TEXT,
    "idempotencyKey" TEXT,
    "actorId" INTEGER,
    "actorName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "data_capture_quota_histories_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "data_capture_quota_histories_idempotencyKey_key" ON "data_capture_quota_histories"("idempotencyKey");
CREATE INDEX IF NOT EXISTS "data_capture_quota_histories_customerId_employeeId_createdAt_idx" ON "data_capture_quota_histories"("customerId", "employeeId", "createdAt");
CREATE INDEX IF NOT EXISTS "data_capture_quota_histories_customerId_createdAt_idx" ON "data_capture_quota_histories"("customerId", "createdAt");

DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'data_capture_quota_histories_quotaId_fkey'
    ) THEN
        ALTER TABLE "data_capture_quota_histories"
            ADD CONSTRAINT "data_capture_quota_histories_quotaId_fkey"
            FOREIGN KEY ("quotaId") REFERENCES "data_capture_employee_quotas"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;
