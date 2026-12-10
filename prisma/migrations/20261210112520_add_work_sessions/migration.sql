-- CreateEnum
CREATE TYPE "WorkSessionStatus" AS ENUM ('IN_PROGRESS', 'PAUSED', 'COMPLETED');

-- CreateEnum
CREATE TYPE "WorkSessionEventType" AS ENUM ('STARTED', 'PAUSED', 'RESUMED', 'COMPLETED');

-- CreateTable
CREATE TABLE "work_sessions" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "employeeId" INTEGER NOT NULL,
    "projectId" INTEGER,
    "taskId" INTEGER,
    "startTime" TIMESTAMP(3) NOT NULL,
    "endTime" TIMESTAMP(3),
    "status" "WorkSessionStatus" NOT NULL DEFAULT 'IN_PROGRESS',
    "accumulatedWorkSeconds" INTEGER NOT NULL DEFAULT 0,
    "accumulatedPauseSeconds" INTEGER NOT NULL DEFAULT 0,
    "currentPauseStartedAt" TIMESTAMP(3),
    "lastResumedAt" TIMESTAMP(3),
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "work_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "work_session_events" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "workSessionId" INTEGER NOT NULL,
    "employeeId" INTEGER NOT NULL,
    "eventType" "WorkSessionEventType" NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "work_session_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "work_pause_history" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "workSessionId" INTEGER NOT NULL,
    "employeeId" INTEGER NOT NULL,
    "pausedAt" TIMESTAMP(3) NOT NULL,
    "resumedAt" TIMESTAMP(3),
    "durationSeconds" INTEGER NOT NULL DEFAULT 0,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "work_pause_history_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "work_sessions_customerId_employeeId_status_idx" ON "work_sessions"("customerId", "employeeId", "status");

-- CreateIndex
CREATE INDEX "work_sessions_employeeId_startTime_idx" ON "work_sessions"("employeeId", "startTime");

-- CreateIndex
CREATE INDEX "work_sessions_projectId_idx" ON "work_sessions"("projectId");

-- CreateIndex
CREATE INDEX "work_sessions_taskId_idx" ON "work_sessions"("taskId");

-- CreateIndex
CREATE INDEX "work_session_events_workSessionId_occurredAt_idx" ON "work_session_events"("workSessionId", "occurredAt");

-- CreateIndex
CREATE INDEX "work_session_events_customerId_employeeId_occurredAt_idx" ON "work_session_events"("customerId", "employeeId", "occurredAt");

-- CreateIndex
CREATE INDEX "work_pause_history_workSessionId_pausedAt_idx" ON "work_pause_history"("workSessionId", "pausedAt");

-- CreateIndex
CREATE INDEX "work_pause_history_customerId_employeeId_pausedAt_idx" ON "work_pause_history"("customerId", "employeeId", "pausedAt");

-- AddForeignKey
ALTER TABLE "work_sessions" ADD CONSTRAINT "work_sessions_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_sessions" ADD CONSTRAINT "work_sessions_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_sessions" ADD CONSTRAINT "work_sessions_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "hrm_projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_sessions" ADD CONSTRAINT "work_sessions_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "hrm_project_tasks"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_session_events" ADD CONSTRAINT "work_session_events_workSessionId_fkey" FOREIGN KEY ("workSessionId") REFERENCES "work_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_pause_history" ADD CONSTRAINT "work_pause_history_workSessionId_fkey" FOREIGN KEY ("workSessionId") REFERENCES "work_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

