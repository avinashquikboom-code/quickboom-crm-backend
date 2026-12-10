-- AlterTable
ALTER TABLE "hrm_project_issues" ADD COLUMN     "dueDate" TIMESTAMP(3),
ADD COLUMN     "featureApprovalStatus" TEXT,
ADD COLUMN     "featureApprovedAt" TIMESTAMP(3),
ADD COLUMN     "featureApprovedById" INTEGER,
ADD COLUMN     "featureRejectionReason" TEXT;

-- CreateTable
CREATE TABLE "hrm_project_issue_assignment_history" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "issueId" INTEGER NOT NULL,
    "previousAssigneeId" INTEGER,
    "newAssigneeId" INTEGER,
    "assignedById" INTEGER NOT NULL,
    "reason" TEXT,
    "notes" TEXT,
    "dueDate" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hrm_project_issue_assignment_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrm_project_issue_status_history" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "issueId" INTEGER NOT NULL,
    "fromStatus" TEXT,
    "toStatus" TEXT NOT NULL,
    "changedById" INTEGER,
    "changedByName" TEXT,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hrm_project_issue_status_history_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "hrm_project_issue_assignment_history_issueId_createdAt_idx" ON "hrm_project_issue_assignment_history"("issueId", "createdAt");

-- CreateIndex
CREATE INDEX "hrm_project_issue_assignment_history_customerId_newAssignee_idx" ON "hrm_project_issue_assignment_history"("customerId", "newAssigneeId");

-- CreateIndex
CREATE INDEX "hrm_project_issue_status_history_issueId_createdAt_idx" ON "hrm_project_issue_status_history"("issueId", "createdAt");

-- AddForeignKey
ALTER TABLE "hrm_project_issue_assignment_history" ADD CONSTRAINT "hrm_project_issue_assignment_history_issueId_fkey" FOREIGN KEY ("issueId") REFERENCES "hrm_project_issues"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_issue_assignment_history" ADD CONSTRAINT "hrm_project_issue_assignment_history_previousAssigneeId_fkey" FOREIGN KEY ("previousAssigneeId") REFERENCES "Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_issue_assignment_history" ADD CONSTRAINT "hrm_project_issue_assignment_history_newAssigneeId_fkey" FOREIGN KEY ("newAssigneeId") REFERENCES "Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_issue_assignment_history" ADD CONSTRAINT "hrm_project_issue_assignment_history_assignedById_fkey" FOREIGN KEY ("assignedById") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_issue_status_history" ADD CONSTRAINT "hrm_project_issue_status_history_issueId_fkey" FOREIGN KEY ("issueId") REFERENCES "hrm_project_issues"("id") ON DELETE CASCADE ON UPDATE CASCADE;

