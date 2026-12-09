-- CreateEnum
CREATE TYPE "HrmProjectReminderType" AS ENUM ('DAYS_7', 'DAYS_3', 'DAY_1', 'DUE_TODAY', 'OVERDUE');

-- AlterTable
ALTER TABLE "hrm_projects" ADD COLUMN     "delayReason" TEXT,
ADD COLUMN     "notifyOnHoldReminders" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "originalExpectedEndDate" TIMESTAMP(3),
ADD COLUMN     "revisedEndDate" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "hrm_project_deadline_extensions" (
    "id" SERIAL NOT NULL,
    "projectId" INTEGER NOT NULL,
    "previousEndDate" TIMESTAMP(3),
    "newEndDate" TIMESTAMP(3) NOT NULL,
    "reason" TEXT NOT NULL,
    "extendedById" INTEGER,
    "extendedByLabel" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hrm_project_deadline_extensions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrm_project_reminder_logs" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "projectId" INTEGER NOT NULL,
    "reminderType" "HrmProjectReminderType" NOT NULL,
    "targetEndDate" TIMESTAMP(3) NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'SENT',
    "recipientsCount" INTEGER NOT NULL DEFAULT 0,
    "channelSummary" JSONB,
    "errorMessage" TEXT,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hrm_project_reminder_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "hrm_project_deadline_extensions_projectId_createdAt_idx" ON "hrm_project_deadline_extensions"("projectId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "hrm_project_reminder_logs_idempotencyKey_key" ON "hrm_project_reminder_logs"("idempotencyKey");

-- CreateIndex
CREATE INDEX "hrm_project_reminder_logs_customerId_projectId_reminderType_idx" ON "hrm_project_reminder_logs"("customerId", "projectId", "reminderType");

-- CreateIndex
CREATE INDEX "hrm_project_reminder_logs_projectId_status_idx" ON "hrm_project_reminder_logs"("projectId", "status");

-- AddForeignKey
ALTER TABLE "hrm_project_deadline_extensions" ADD CONSTRAINT "hrm_project_deadline_extensions_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "hrm_projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_reminder_logs" ADD CONSTRAINT "hrm_project_reminder_logs_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "hrm_projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

