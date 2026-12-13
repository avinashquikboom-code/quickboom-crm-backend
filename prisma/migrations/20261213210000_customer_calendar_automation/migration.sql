-- Admin-Controlled Customer Calendar Auto-Scheduling Configuration & Audit Logs

ALTER TABLE "customers"
  ADD COLUMN IF NOT EXISTS "calendarAutoScheduleEnabled" BOOLEAN,
  ADD COLUMN IF NOT EXISTS "calendarDelayDays" INTEGER,
  ADD COLUMN IF NOT EXISTS "calendarCustomStartDate" TIMESTAMP(3);

ALTER TABLE "Plan"
  ADD COLUMN IF NOT EXISTS "calendarAutoScheduleEnabled" BOOLEAN,
  ADD COLUMN IF NOT EXISTS "calendarDelayDays" INTEGER;

ALTER TABLE "customer_subscriptions"
  ADD COLUMN IF NOT EXISTS "calendarScheduledStartDate" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "calendarDelayDaysSnapshot" INTEGER,
  ADD COLUMN IF NOT EXISTS "calendarConfigSource" TEXT,
  ADD COLUMN IF NOT EXISTS "calendarGenerationStatus" TEXT DEFAULT 'PENDING',
  ADD COLUMN IF NOT EXISTS "calendarLastGeneratedAt" TIMESTAMP(3);

ALTER TABLE "general_settings"
  ADD COLUMN IF NOT EXISTS "calendarAutoScheduleEnabled" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "calendarDefaultDelayDays" INTEGER NOT NULL DEFAULT 2,
  ADD COLUMN IF NOT EXISTS "calendarApplyToNewCustomers" BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE IF NOT EXISTS "customer_calendar_schedule_logs" (
  "id" SERIAL NOT NULL,
  "customerId" INTEGER NOT NULL,
  "subscriptionId" INTEGER,
  "action" TEXT NOT NULL,
  "previousStartDate" TIMESTAMP(3),
  "newStartDate" TIMESTAMP(3),
  "delayDays" INTEGER,
  "configSource" TEXT,
  "status" TEXT NOT NULL DEFAULT 'SUCCESS',
  "notes" TEXT,
  "actorUserId" INTEGER,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "customer_calendar_schedule_logs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "customer_calendar_schedule_logs_customerId_createdAt_idx"
  ON "customer_calendar_schedule_logs"("customerId", "createdAt");

CREATE INDEX IF NOT EXISTS "customer_calendar_schedule_logs_subscriptionId_createdAt_idx"
  ON "customer_calendar_schedule_logs"("subscriptionId", "createdAt");
