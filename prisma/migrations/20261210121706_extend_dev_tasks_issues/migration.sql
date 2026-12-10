-- AlterTable
ALTER TABLE "hrm_project_issues" ADD COLUMN     "actualResult" TEXT,
ADD COLUMN     "expectedResult" TEXT,
ADD COLUMN     "issueType" TEXT NOT NULL DEFAULT 'BUG',
ADD COLUMN     "notes" TEXT,
ADD COLUMN     "relatedTaskId" INTEGER;

-- AlterTable
ALTER TABLE "hrm_project_tasks" ADD COLUMN     "category" TEXT NOT NULL DEFAULT 'DEVELOPMENT',
ADD COLUMN     "notes" TEXT,
ADD COLUMN     "relatedIssueId" INTEGER,
ADD COLUMN     "source" TEXT NOT NULL DEFAULT 'ADMIN_PANEL';

-- AddForeignKey
ALTER TABLE "hrm_project_tasks" ADD CONSTRAINT "hrm_project_tasks_relatedIssueId_fkey" FOREIGN KEY ("relatedIssueId") REFERENCES "hrm_project_issues"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_issues" ADD CONSTRAINT "hrm_project_issues_relatedTaskId_fkey" FOREIGN KEY ("relatedTaskId") REFERENCES "hrm_project_tasks"("id") ON DELETE SET NULL ON UPDATE CASCADE;

