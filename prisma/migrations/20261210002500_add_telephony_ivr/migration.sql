-- CreateEnum
CREATE TYPE "CallDirection" AS ENUM ('INBOUND', 'OUTBOUND_AGENT', 'OUTBOUND_CAMPAIGN');

-- CreateEnum
CREATE TYPE "CallLifecycleStatus" AS ENUM ('INITIATED', 'RINGING', 'ANSWERED', 'BRIDGED', 'ON_HOLD', 'COMPLETED', 'BUSY', 'NO_ANSWER', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "CallQueueStrategy" AS ENUM ('RING_ALL', 'ROUND_ROBIN', 'LEAST_RECENT', 'LONGEST_IDLE');

-- CreateEnum
CREATE TYPE "AgentCallAvailability" AS ENUM ('ONLINE', 'BUSY', 'AWAY', 'OFFLINE');

-- CreateEnum
CREATE TYPE "CallCampaignStatus" AS ENUM ('DRAFT', 'SCHEDULED', 'RUNNING', 'PAUSED', 'COMPLETED', 'STOPPED');

-- CreateTable
CREATE TABLE "sip_trunks" (
    "id" SERIAL NOT NULL,
    "providerName" VARCHAR(150) NOT NULL,
    "sipServer" VARCHAR(255) NOT NULL,
    "sipPort" INTEGER NOT NULL DEFAULT 5060,
    "transport" VARCHAR(16) NOT NULL DEFAULT 'UDP',
    "authMode" VARCHAR(32) NOT NULL DEFAULT 'REGISTRATION',
    "sipUsername" VARCHAR(150),
    "sipPasswordEncrypted" TEXT,
    "authorizedIps" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "businessNumber" VARCHAR(32) NOT NULL,
    "callerId" VARCHAR(32),
    "maxConcurrentChannels" INTEGER NOT NULL DEFAULT 10,
    "outboundPrefix" VARCHAR(16),
    "registrationStatus" VARCHAR(32) NOT NULL DEFAULT 'NOT_CONFIGURED',
    "lastTestedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "tenantId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sip_trunks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ivr_flows" (
    "id" SERIAL NOT NULL,
    "name" VARCHAR(150) NOT NULL,
    "description" TEXT,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "status" VARCHAR(32) NOT NULL DEFAULT 'DRAFT',
    "activeVersionId" INTEGER,
    "tenantId" INTEGER,
    "createdById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ivr_flows_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ivr_flow_versions" (
    "id" SERIAL NOT NULL,
    "flowId" INTEGER NOT NULL,
    "versionNumber" INTEGER NOT NULL,
    "nodesJson" JSONB NOT NULL,
    "edgesJson" JSONB NOT NULL,
    "isPublished" BOOLEAN NOT NULL DEFAULT false,
    "publishedAt" TIMESTAMP(3),
    "publishedById" INTEGER,
    "publishedByName" VARCHAR(150),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ivr_flow_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "call_queues" (
    "id" SERIAL NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "departmentName" VARCHAR(120),
    "strategy" "CallQueueStrategy" NOT NULL DEFAULT 'RING_ALL',
    "maxWaitSeconds" INTEGER NOT NULL DEFAULT 45,
    "fallbackAction" VARCHAR(32) NOT NULL DEFAULT 'VOICEMAIL',
    "fallbackTarget" VARCHAR(120),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "tenantId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "call_queues_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "employee_extensions" (
    "id" SERIAL NOT NULL,
    "employeeId" INTEGER NOT NULL,
    "extensionNumber" VARCHAR(16) NOT NULL,
    "sipEndpoint" VARCHAR(120) NOT NULL,
    "sipPasswordEncrypted" TEXT,
    "departmentName" VARCHAR(120),
    "availability" "AgentCallAvailability" NOT NULL DEFAULT 'OFFLINE',
    "canMakeOutbound" BOOLEAN NOT NULL DEFAULT true,
    "canReceiveInbound" BOOLEAN NOT NULL DEFAULT true,
    "canTransfer" BOOLEAN NOT NULL DEFAULT true,
    "maxConcurrentCalls" INTEGER NOT NULL DEFAULT 1,
    "queueId" INTEGER,
    "lastCallAt" TIMESTAMP(3),
    "tenantId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "employee_extensions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "telephony_business_hours" (
    "id" SERIAL NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "timezone" VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
    "scheduleJson" JSONB NOT NULL,
    "holidaysJson" JSONB,
    "afterHoursAction" VARCHAR(32) NOT NULL DEFAULT 'VOICEMAIL',
    "afterHoursGreeting" TEXT,
    "isDefault" BOOLEAN NOT NULL DEFAULT true,
    "tenantId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "telephony_business_hours_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "call_campaigns" (
    "id" SERIAL NOT NULL,
    "name" VARCHAR(150) NOT NULL,
    "description" TEXT,
    "status" "CallCampaignStatus" NOT NULL DEFAULT 'DRAFT',
    "ivrFlowId" INTEGER,
    "audioPromptText" TEXT,
    "collectDtmf" BOOLEAN NOT NULL DEFAULT false,
    "maxConcurrentCalls" INTEGER NOT NULL DEFAULT 3,
    "callsPerMinute" INTEGER NOT NULL DEFAULT 10,
    "dailyLimit" INTEGER NOT NULL DEFAULT 200,
    "maxRetries" INTEGER NOT NULL DEFAULT 1,
    "consentVerified" BOOLEAN NOT NULL DEFAULT false,
    "dltVoiceApproved" BOOLEAN NOT NULL DEFAULT false,
    "scheduledAt" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdById" INTEGER,
    "tenantId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "call_campaigns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "call_campaign_recipients" (
    "id" SERIAL NOT NULL,
    "campaignId" INTEGER NOT NULL,
    "phone" VARCHAR(32) NOT NULL,
    "normalizedPhone" VARCHAR(32) NOT NULL,
    "name" VARCHAR(150),
    "customerId" INTEGER,
    "leadId" INTEGER,
    "consentConfirmed" BOOLEAN NOT NULL DEFAULT false,
    "status" VARCHAR(32) NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "dtmfInput" VARCHAR(16),
    "outcome" VARCHAR(120),
    "lastAttemptAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "call_campaign_recipients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "call_records" (
    "id" SERIAL NOT NULL,
    "callUuid" VARCHAR(64) NOT NULL,
    "asteriskChannelId" VARCHAR(128),
    "direction" "CallDirection" NOT NULL,
    "status" "CallLifecycleStatus" NOT NULL DEFAULT 'INITIATED',
    "fromNumber" VARCHAR(32) NOT NULL,
    "toNumber" VARCHAR(32) NOT NULL,
    "normalizedCaller" VARCHAR(32),
    "callerName" VARCHAR(150),
    "leadId" INTEGER,
    "customerId" INTEGER,
    "employeeId" INTEGER,
    "extensionId" INTEGER,
    "queueId" INTEGER,
    "ivrFlowId" INTEGER,
    "campaignId" INTEGER,
    "sipTrunkId" INTEGER,
    "departmentName" VARCHAR(120),
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "answeredAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "durationSeconds" INTEGER NOT NULL DEFAULT 0,
    "waitSeconds" INTEGER NOT NULL DEFAULT 0,
    "outcome" VARCHAR(120),
    "notes" TEXT,
    "dtmfDigits" VARCHAR(32),
    "recordingConsentPlayed" BOOLEAN NOT NULL DEFAULT true,
    "tenantId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "call_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "call_recordings" (
    "id" SERIAL NOT NULL,
    "callId" INTEGER NOT NULL,
    "s3Key" VARCHAR(512) NOT NULL,
    "durationSeconds" INTEGER NOT NULL DEFAULT 0,
    "fileSizeBytes" INTEGER NOT NULL DEFAULT 0,
    "status" VARCHAR(32) NOT NULL DEFAULT 'AVAILABLE',
    "retentionDays" INTEGER NOT NULL DEFAULT 90,
    "expiresAt" TIMESTAMP(3),
    "leadId" INTEGER,
    "customerId" INTEGER,
    "employeeId" INTEGER,
    "tenantId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "call_recordings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "call_events" (
    "id" SERIAL NOT NULL,
    "callId" INTEGER NOT NULL,
    "eventKey" VARCHAR(128) NOT NULL,
    "eventType" VARCHAR(64) NOT NULL,
    "status" VARCHAR(32),
    "payload" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "call_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "call_audit_logs" (
    "id" SERIAL NOT NULL,
    "actorUserId" INTEGER,
    "actorName" VARCHAR(150),
    "action" VARCHAR(64) NOT NULL,
    "entityType" VARCHAR(64) NOT NULL,
    "entityId" VARCHAR(64) NOT NULL,
    "details" JSONB,
    "tenantId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "call_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sip_trunks_tenantId_isActive_idx" ON "sip_trunks"("tenantId", "isActive");

-- CreateIndex
CREATE INDEX "ivr_flows_tenantId_status_idx" ON "ivr_flows"("tenantId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ivr_flow_versions_flowId_versionNumber_key" ON "ivr_flow_versions"("flowId", "versionNumber");

-- CreateIndex
CREATE INDEX "call_queues_tenantId_isActive_idx" ON "call_queues"("tenantId", "isActive");

-- CreateIndex
CREATE UNIQUE INDEX "employee_extensions_employeeId_key" ON "employee_extensions"("employeeId");

-- CreateIndex
CREATE INDEX "employee_extensions_tenantId_extensionNumber_idx" ON "employee_extensions"("tenantId", "extensionNumber");

-- CreateIndex
CREATE INDEX "employee_extensions_queueId_availability_idx" ON "employee_extensions"("queueId", "availability");

-- CreateIndex
CREATE INDEX "telephony_business_hours_tenantId_isDefault_idx" ON "telephony_business_hours"("tenantId", "isDefault");

-- CreateIndex
CREATE INDEX "call_campaigns_tenantId_status_idx" ON "call_campaigns"("tenantId", "status");

-- CreateIndex
CREATE INDEX "call_campaign_recipients_campaignId_status_idx" ON "call_campaign_recipients"("campaignId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "call_records_callUuid_key" ON "call_records"("callUuid");

-- CreateIndex
CREATE INDEX "call_records_tenantId_direction_startedAt_idx" ON "call_records"("tenantId", "direction", "startedAt");

-- CreateIndex
CREATE INDEX "call_records_tenantId_status_idx" ON "call_records"("tenantId", "status");

-- CreateIndex
CREATE INDEX "call_records_employeeId_startedAt_idx" ON "call_records"("employeeId", "startedAt");

-- CreateIndex
CREATE INDEX "call_records_customerId_idx" ON "call_records"("customerId");

-- CreateIndex
CREATE INDEX "call_records_leadId_idx" ON "call_records"("leadId");

-- CreateIndex
CREATE UNIQUE INDEX "call_recordings_callId_key" ON "call_recordings"("callId");

-- CreateIndex
CREATE INDEX "call_recordings_tenantId_createdAt_idx" ON "call_recordings"("tenantId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "call_events_eventKey_key" ON "call_events"("eventKey");

-- CreateIndex
CREATE INDEX "call_events_callId_createdAt_idx" ON "call_events"("callId", "createdAt");

-- CreateIndex
CREATE INDEX "call_audit_logs_tenantId_createdAt_idx" ON "call_audit_logs"("tenantId", "createdAt");

-- AddForeignKey
ALTER TABLE "ivr_flow_versions" ADD CONSTRAINT "ivr_flow_versions_flowId_fkey" FOREIGN KEY ("flowId") REFERENCES "ivr_flows"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "employee_extensions" ADD CONSTRAINT "employee_extensions_queueId_fkey" FOREIGN KEY ("queueId") REFERENCES "call_queues"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "call_campaign_recipients" ADD CONSTRAINT "call_campaign_recipients_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "call_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "call_records" ADD CONSTRAINT "call_records_sipTrunkId_fkey" FOREIGN KEY ("sipTrunkId") REFERENCES "sip_trunks"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "call_records" ADD CONSTRAINT "call_records_ivrFlowId_fkey" FOREIGN KEY ("ivrFlowId") REFERENCES "ivr_flows"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "call_records" ADD CONSTRAINT "call_records_queueId_fkey" FOREIGN KEY ("queueId") REFERENCES "call_queues"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "call_records" ADD CONSTRAINT "call_records_extensionId_fkey" FOREIGN KEY ("extensionId") REFERENCES "employee_extensions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "call_records" ADD CONSTRAINT "call_records_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "call_campaigns"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "call_recordings" ADD CONSTRAINT "call_recordings_callId_fkey" FOREIGN KEY ("callId") REFERENCES "call_records"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "call_events" ADD CONSTRAINT "call_events_callId_fkey" FOREIGN KEY ("callId") REFERENCES "call_records"("id") ON DELETE CASCADE ON UPDATE CASCADE;

