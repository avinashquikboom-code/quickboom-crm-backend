-- CreateEnum
CREATE TYPE "HrmProjectIssueSeverity" AS ENUM ('CRITICAL', 'HIGH', 'MEDIUM', 'LOW');

-- CreateEnum
CREATE TYPE "HrmProjectIssueStatus" AS ENUM ('OPEN', 'ASSIGNED', 'IN_PROGRESS', 'FIXED', 'READY_FOR_TESTING', 'REOPENED', 'CLOSED');

-- CreateTable
CREATE TABLE "hrm_project_issues" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "projectId" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "reproductionSteps" TEXT,
    "severity" "HrmProjectIssueSeverity" NOT NULL DEFAULT 'MEDIUM',
    "priority" "HrmProjectPriority" NOT NULL DEFAULT 'MEDIUM',
    "status" "HrmProjectIssueStatus" NOT NULL DEFAULT 'OPEN',
    "assignedToId" INTEGER,
    "reportedById" INTEGER,
    "reportedByName" TEXT,
    "attachmentsJson" JSONB,
    "resolutionNotes" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "hrm_project_issues_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrm_project_issue_comments" (
    "id" SERIAL NOT NULL,
    "issueId" INTEGER NOT NULL,
    "authorId" INTEGER,
    "authorName" TEXT NOT NULL,
    "comment" TEXT NOT NULL,
    "attachments" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hrm_project_issue_comments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "hrm_project_issues_customerId_projectId_status_idx" ON "hrm_project_issues"("customerId", "projectId", "status");

-- CreateIndex
CREATE INDEX "hrm_project_issues_assignedToId_status_idx" ON "hrm_project_issues"("assignedToId", "status");

-- CreateIndex
CREATE INDEX "hrm_project_issue_comments_issueId_createdAt_idx" ON "hrm_project_issue_comments"("issueId", "createdAt");

-- AddForeignKey
ALTER TABLE "hrm_project_issues" ADD CONSTRAINT "hrm_project_issues_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "hrm_projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_issue_comments" ADD CONSTRAINT "hrm_project_issue_comments_issueId_fkey" FOREIGN KEY ("issueId") REFERENCES "hrm_project_issues"("id") ON DELETE CASCADE ON UPDATE CASCADE;

