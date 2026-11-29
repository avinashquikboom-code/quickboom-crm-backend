-- Push notifications as a third HRM delivery channel
ALTER TYPE "HrmNotificationChannel" ADD VALUE IF NOT EXISTS 'PUSH';
ALTER TABLE "hrm_report_settings" ADD COLUMN IF NOT EXISTS "pushEnabled" BOOLEAN NOT NULL DEFAULT true;

-- Monthly reports now run at a time on the 1st of the following month (IST).
-- Rows still on the old last-day default move to midnight; custom times are kept.
ALTER TABLE "hrm_report_settings" ALTER COLUMN "deliveryTime" SET DEFAULT '00:00';
UPDATE "hrm_report_settings" SET "deliveryTime" = '00:00' WHERE "deliveryTime" = '18:30';

-- Versioned monthly report PDFs
ALTER TABLE "hrm_employee_monthly_reports" ADD COLUMN IF NOT EXISTS "version" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "hrm_employee_monthly_reports" ADD COLUMN IF NOT EXISTS "contentHash" TEXT;

CREATE TABLE IF NOT EXISTS "hrm_employee_monthly_report_versions" (
    "id" SERIAL NOT NULL,
    "reportId" INTEGER NOT NULL,
    "customerId" INTEGER NOT NULL,
    "employeeId" INTEGER NOT NULL,
    "year" INTEGER NOT NULL,
    "month" INTEGER NOT NULL,
    "reportType" "HrmReportType" NOT NULL,
    "version" INTEGER NOT NULL,
    "isProvisional" BOOLEAN NOT NULL DEFAULT false,
    "fileName" TEXT NOT NULL,
    "storageKey" TEXT,
    "contentHash" TEXT,
    "summary" JSONB,
    "generatedAt" TIMESTAMP(3),
    "supersededAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reason" TEXT,
    CONSTRAINT "hrm_employee_monthly_report_versions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "hrm_employee_monthly_report_versions_reportId_version_key" ON "hrm_employee_monthly_report_versions"("reportId", "version");
CREATE INDEX IF NOT EXISTS "hrm_employee_monthly_report_versions_customerId_employeeId_year_month_idx" ON "hrm_employee_monthly_report_versions"("customerId", "employeeId", "year", "month");
DO $$ BEGIN
  ALTER TABLE "hrm_employee_monthly_report_versions" ADD CONSTRAINT "hrm_employee_monthly_report_versions_reportId_fkey"
    FOREIGN KEY ("reportId") REFERENCES "hrm_employee_monthly_reports"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
