-- CreateEnum
CREATE TYPE "WorkChangeRequestStatus" AS ENUM ('PENDING', 'UNDER_REVIEW', 'APPROVED', 'REJECTED', 'COMPLETED');

-- AlterTable
ALTER TABLE "Work" ADD COLUMN     "caption" TEXT,
ADD COLUMN     "customerRemarks" TEXT,
ADD COLUMN     "internalNotes" TEXT,
ADD COLUMN     "originalScheduledDate" TIMESTAMP(3),
ADD COLUMN     "topic" TEXT;

-- CreateTable
CREATE TABLE "work_change_requests" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "workId" INTEGER NOT NULL,
    "subscriptionId" INTEGER,
    "requestedByUserId" INTEGER,
    "requestType" TEXT NOT NULL,
    "requestedDate" TIMESTAMP(3),
    "requestedTime" TEXT,
    "requestedWorkType" "WorkType",
    "requestedTopic" TEXT,
    "requestedCaption" TEXT,
    "instructions" TEXT,
    "referenceUrl" TEXT,
    "status" "WorkChangeRequestStatus" NOT NULL DEFAULT 'PENDING',
    "adminResponse" TEXT,
    "internalNote" TEXT,
    "reviewedByUserId" INTEGER,
    "reviewedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "previousSnapshot" JSONB,
    "idempotencyKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "work_change_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "work_change_requests_customerId_status_idx" ON "work_change_requests"("customerId", "status");

-- CreateIndex
CREATE INDEX "work_change_requests_workId_idx" ON "work_change_requests"("workId");

-- CreateIndex
CREATE INDEX "work_change_requests_subscriptionId_idx" ON "work_change_requests"("subscriptionId");

-- CreateIndex
CREATE UNIQUE INDEX "work_change_requests_customerId_idempotencyKey_key" ON "work_change_requests"("customerId", "idempotencyKey");

-- AddForeignKey
ALTER TABLE "work_change_requests" ADD CONSTRAINT "work_change_requests_workId_fkey" FOREIGN KEY ("workId") REFERENCES "Work"("id") ON DELETE CASCADE ON UPDATE CASCADE;

