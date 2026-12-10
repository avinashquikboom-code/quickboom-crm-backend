-- AlterTable
ALTER TABLE "hrm_project_tasks" ADD COLUMN     "assignedById" INTEGER;

-- CreateTable
CREATE TABLE "hrm_project_task_assignment_history" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "taskId" INTEGER NOT NULL,
    "previousAssigneeId" INTEGER,
    "newAssigneeId" INTEGER,
    "transferredById" INTEGER NOT NULL,
    "action" TEXT NOT NULL DEFAULT 'ASSIGNED',
    "reason" TEXT,
    "notes" TEXT,
    "status" TEXT NOT NULL DEFAULT 'COMPLETED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hrm_project_task_assignment_history_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "hrm_project_task_assignment_history_taskId_createdAt_idx" ON "hrm_project_task_assignment_history"("taskId", "createdAt");

-- CreateIndex
CREATE INDEX "hrm_project_task_assignment_history_customerId_newAssigneeI_idx" ON "hrm_project_task_assignment_history"("customerId", "newAssigneeId");

-- CreateIndex
CREATE INDEX "hrm_project_task_assignment_history_customerId_transferredB_idx" ON "hrm_project_task_assignment_history"("customerId", "transferredById");

-- AddForeignKey
ALTER TABLE "hrm_project_task_assignment_history" ADD CONSTRAINT "hrm_project_task_assignment_history_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "hrm_project_tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_task_assignment_history" ADD CONSTRAINT "hrm_project_task_assignment_history_previousAssigneeId_fkey" FOREIGN KEY ("previousAssigneeId") REFERENCES "Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_task_assignment_history" ADD CONSTRAINT "hrm_project_task_assignment_history_newAssigneeId_fkey" FOREIGN KEY ("newAssigneeId") REFERENCES "Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_task_assignment_history" ADD CONSTRAINT "hrm_project_task_assignment_history_transferredById_fkey" FOREIGN KEY ("transferredById") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

