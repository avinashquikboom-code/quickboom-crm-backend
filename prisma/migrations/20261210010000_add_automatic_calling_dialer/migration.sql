-- AlterTable
ALTER TABLE "call_campaign_recipients" ADD COLUMN     "company" VARCHAR(150),
ADD COLUMN     "customReference" VARCHAR(120),
ADD COLUMN     "email" VARCHAR(150),
ADD COLUMN     "lockedAt" TIMESTAMP(3),
ADD COLUMN     "nextRetryAt" TIMESTAMP(3),
ADD COLUMN     "source" VARCHAR(32) NOT NULL DEFAULT 'CRM';

-- AlterTable
ALTER TABLE "call_campaigns" ADD COLUMN     "businessHoursId" INTEGER,
ADD COLUMN     "callerId" VARCHAR(32),
ADD COLUMN     "campaignType" VARCHAR(32) NOT NULL DEFAULT 'AUTO_IVR',
ADD COLUMN     "dialingStrategy" VARCHAR(32),
ADD COLUMN     "keypadConfigJson" JSONB,
ADD COLUMN     "language" VARCHAR(16) NOT NULL DEFAULT 'en-IN',
ADD COLUMN     "maxAttemptsPerContact" INTEGER NOT NULL DEFAULT 2,
ADD COLUMN     "priority" INTEGER NOT NULL DEFAULT 5,
ADD COLUMN     "queueId" INTEGER,
ADD COLUMN     "retryIntervalMinutes" INTEGER NOT NULL DEFAULT 15,
ADD COLUMN     "scheduleJson" JSONB,
ADD COLUMN     "sipTrunkId" INTEGER,
ADD COLUMN     "workerLockedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "campaign_import_jobs" (
    "id" SERIAL NOT NULL,
    "campaignId" INTEGER NOT NULL,
    "filename" VARCHAR(255) NOT NULL,
    "fileType" VARCHAR(16) NOT NULL,
    "totalRows" INTEGER NOT NULL DEFAULT 0,
    "validRows" INTEGER NOT NULL DEFAULT 0,
    "rejectedRows" INTEGER NOT NULL DEFAULT 0,
    "duplicateRows" INTEGER NOT NULL DEFAULT 0,
    "detectedColumnsJson" JSONB,
    "columnMappingJson" JSONB,
    "previewRowsJson" JSONB,
    "status" VARCHAR(32) NOT NULL DEFAULT 'PREVIEW',
    "createdById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "campaign_import_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "campaign_execution_logs" (
    "id" SERIAL NOT NULL,
    "campaignId" INTEGER NOT NULL,
    "recipientId" INTEGER,
    "level" VARCHAR(16) NOT NULL DEFAULT 'INFO',
    "event" VARCHAR(64) NOT NULL,
    "message" TEXT NOT NULL,
    "details" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "campaign_execution_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "callback_requests" (
    "id" SERIAL NOT NULL,
    "campaignId" INTEGER,
    "callId" INTEGER,
    "recipientId" INTEGER,
    "customerId" INTEGER,
    "leadId" INTEGER,
    "phone" VARCHAR(32) NOT NULL,
    "normalizedPhone" VARCHAR(32) NOT NULL,
    "contactName" VARCHAR(150),
    "departmentName" VARCHAR(120),
    "queueId" INTEGER,
    "assignedEmployeeId" INTEGER,
    "status" VARCHAR(32) NOT NULL DEFAULT 'PENDING',
    "notes" TEXT,
    "outcome" VARCHAR(120),
    "completedAt" TIMESTAMP(3),
    "tenantId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "callback_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "campaign_suppression_entries" (
    "id" SERIAL NOT NULL,
    "phone" VARCHAR(32) NOT NULL,
    "normalizedPhone" VARCHAR(32) NOT NULL,
    "reason" VARCHAR(32) NOT NULL DEFAULT 'OPT_OUT',
    "sourceCampaignId" INTEGER,
    "tenantId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "campaign_suppression_entries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "campaign_import_jobs_campaignId_createdAt_idx" ON "campaign_import_jobs"("campaignId", "createdAt");

-- CreateIndex
CREATE INDEX "campaign_execution_logs_campaignId_createdAt_idx" ON "campaign_execution_logs"("campaignId", "createdAt");

-- CreateIndex
CREATE INDEX "callback_requests_tenantId_status_idx" ON "callback_requests"("tenantId", "status");

-- CreateIndex
CREATE INDEX "callback_requests_campaignId_status_idx" ON "callback_requests"("campaignId", "status");

-- CreateIndex
CREATE INDEX "campaign_suppression_entries_normalizedPhone_idx" ON "campaign_suppression_entries"("normalizedPhone");

-- CreateIndex
CREATE UNIQUE INDEX "campaign_suppression_entries_tenantId_normalizedPhone_key" ON "campaign_suppression_entries"("tenantId", "normalizedPhone");

-- CreateIndex
CREATE INDEX "call_campaign_recipients_campaignId_normalizedPhone_idx" ON "call_campaign_recipients"("campaignId", "normalizedPhone");

-- CreateIndex
CREATE INDEX "call_campaigns_tenantId_campaignType_idx" ON "call_campaigns"("tenantId", "campaignType");

-- AddForeignKey
ALTER TABLE "campaign_import_jobs" ADD CONSTRAINT "campaign_import_jobs_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "call_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_execution_logs" ADD CONSTRAINT "campaign_execution_logs_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "call_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "callback_requests" ADD CONSTRAINT "callback_requests_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "call_campaigns"("id") ON DELETE SET NULL ON UPDATE CASCADE;

