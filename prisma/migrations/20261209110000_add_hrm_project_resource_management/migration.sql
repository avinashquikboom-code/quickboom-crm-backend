-- CreateEnum
CREATE TYPE "HrmProjectStatus" AS ENUM ('PLANNING', 'UPCOMING', 'ACTIVE', 'ON_HOLD', 'COMPLETED', 'CANCELLED', 'DELAYED');

-- CreateEnum
CREATE TYPE "HrmProjectPriority" AS ENUM ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL');

-- CreateEnum
CREATE TYPE "HrmTechCategory" AS ENUM ('FRONTEND', 'BACKEND', 'MOBILE', 'DATABASE', 'DEVOPS', 'CLOUD', 'TESTING', 'INTEGRATIONS');

-- CreateEnum
CREATE TYPE "HrmProficiencyLevel" AS ENUM ('BEGINNER', 'INTERMEDIATE', 'ADVANCED', 'EXPERT');

-- CreateEnum
CREATE TYPE "HrmProjectTaskStatus" AS ENUM ('TODO', 'ASSIGNED', 'IN_PROGRESS', 'CODE_REVIEW', 'TESTING', 'BLOCKED', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "HrmProjectTaskType" AS ENUM ('FRONTEND_DEVELOPMENT', 'BACKEND_DEVELOPMENT', 'FLUTTER_DEVELOPMENT', 'UI_UX_DESIGN', 'API_INTEGRATION', 'DATABASE', 'BUG_FIX', 'TESTING', 'DEPLOYMENT', 'DOCUMENTATION');

-- CreateEnum
CREATE TYPE "HrmMilestoneStatus" AS ENUM ('PENDING', 'IN_PROGRESS', 'COMPLETED', 'DELAYED');

-- CreateEnum
CREATE TYPE "HrmProjectDocumentType" AS ENUM ('REQUIREMENTS', 'SRS', 'API_DOCS', 'ARCHITECTURE', 'DESIGN', 'TEST_REPORT', 'CLIENT_APPROVAL', 'OTHER');

-- DropForeignKey
ALTER TABLE "candidate_applications" DROP CONSTRAINT "candidate_applications_hiringFormId_fkey";

-- DropForeignKey
ALTER TABLE "candidate_interviews" DROP CONSTRAINT "candidate_interviews_applicationId_fkey";

-- DropForeignKey
ALTER TABLE "candidate_notification_logs" DROP CONSTRAINT "candidate_notification_logs_applicationId_fkey";

-- DropForeignKey
ALTER TABLE "candidate_status_histories" DROP CONSTRAINT "candidate_status_histories_applicationId_fkey";

-- DropForeignKey
ALTER TABLE "commission_shares" DROP CONSTRAINT "commission_shares_commissionId_fkey";

-- DropForeignKey
ALTER TABLE "commission_shares" DROP CONSTRAINT "commission_shares_employeeId_fkey";

-- DropForeignKey
ALTER TABLE "commission_shares" DROP CONSTRAINT "commission_shares_payrollItemId_fkey";

-- DropIndex
DROP INDEX "Employee_workMode_idx";

-- DropIndex
DROP INDEX "User_customerPasswordResetAuthExpiresAt_idx";

-- DropIndex
DROP INDEX "User_customerPasswordResetOtpExpiresAt_idx";

-- DropIndex
DROP INDEX "customers_isDeleted_deletedAt_idx";

-- DropIndex
DROP INDEX "daily_performance_reports_emailStatus_whatsappStatus_nextRe_idx";

-- DropIndex
DROP INDEX "telecaller_reward_slabs_idx";

-- AlterTable
ALTER TABLE "ShiftAssignmentHistory" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- AlterTable
ALTER TABLE "candidate_applications" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- AlterTable
ALTER TABLE "data_capture_employee_quotas" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- AlterTable
ALTER TABLE "hiring_forms" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- AlterTable
ALTER TABLE "invoice_payments" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- AlterTable
ALTER TABLE "marketing_banners" ALTER COLUMN "title" SET DEFAULT '';

-- AlterTable
ALTER TABLE "office_expenses" ADD COLUMN     "projectId" INTEGER;

-- AlterTable
ALTER TABLE "recurring_office_expenses" ADD COLUMN     "projectId" INTEGER;

-- AlterTable
ALTER TABLE "telecaller_reward_ledgers" ALTER COLUMN "status" SET DEFAULT 'EARNED',
ALTER COLUMN "updatedAt" DROP DEFAULT;

-- AlterTable
ALTER TABLE "telecaller_reward_slabs" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- AlterTable
ALTER TABLE "whatsapp_conversations" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- AlterTable
ALTER TABLE "whatsapp_messages" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- DropTable
DROP TABLE "commission_shares";

-- CreateTable
CREATE TABLE "hrm_employee_skills" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "employeeId" INTEGER NOT NULL,
    "skillName" TEXT NOT NULL,
    "category" "HrmTechCategory" NOT NULL DEFAULT 'BACKEND',
    "proficiency" "HrmProficiencyLevel" NOT NULL DEFAULT 'INTERMEDIATE',
    "yearsOfExp" DECIMAL(4,1),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "hrm_employee_skills_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrm_technologies" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "category" "HrmTechCategory" NOT NULL,
    "description" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "hrm_technologies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrm_projects" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "branchId" INTEGER,
    "name" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "clientName" TEXT,
    "clientCustomerId" INTEGER,
    "description" TEXT,
    "projectType" TEXT,
    "priority" "HrmProjectPriority" NOT NULL DEFAULT 'MEDIUM',
    "startDate" TIMESTAMP(3),
    "expectedEndDate" TIMESTAMP(3),
    "actualEndDate" TIMESTAMP(3),
    "projectManagerId" INTEGER,
    "teamId" INTEGER,
    "status" "HrmProjectStatus" NOT NULL DEFAULT 'PLANNING',
    "progressPercent" INTEGER NOT NULL DEFAULT 0,
    "estimatedBudget" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "actualCost" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "repositoryUrl" TEXT,
    "documentationUrl" TEXT,
    "notes" TEXT,
    "isArchived" BOOLEAN NOT NULL DEFAULT false,
    "createdById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "hrm_projects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrm_project_technologies" (
    "id" SERIAL NOT NULL,
    "projectId" INTEGER NOT NULL,
    "technologyId" INTEGER NOT NULL,
    "requiredProficiency" "HrmProficiencyLevel" NOT NULL DEFAULT 'INTERMEDIATE',
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hrm_project_technologies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrm_project_resource_requirements" (
    "id" SERIAL NOT NULL,
    "projectId" INTEGER NOT NULL,
    "roleName" TEXT NOT NULL,
    "requiredSkills" JSONB,
    "technologyNames" JSONB,
    "requiredCount" INTEGER NOT NULL DEFAULT 1,
    "experienceLevel" TEXT,
    "allocationPercent" INTEGER NOT NULL DEFAULT 100,
    "expectedDuration" TEXT,
    "priority" "HrmProjectPriority" NOT NULL DEFAULT 'MEDIUM',
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "hrm_project_resource_requirements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrm_project_assignments" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "projectId" INTEGER NOT NULL,
    "employeeId" INTEGER NOT NULL,
    "requirementId" INTEGER,
    "roleName" TEXT NOT NULL,
    "allocationPercent" INTEGER NOT NULL DEFAULT 100,
    "startDate" TIMESTAMP(3) NOT NULL,
    "endDate" TIMESTAMP(3),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "assignedById" INTEGER,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "hrm_project_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrm_project_milestones" (
    "id" SERIAL NOT NULL,
    "projectId" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "dueDate" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),
    "status" "HrmMilestoneStatus" NOT NULL DEFAULT 'PENDING',
    "weightPercent" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "hrm_project_milestones_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrm_project_tasks" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "projectId" INTEGER NOT NULL,
    "milestoneId" INTEGER,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "assignedEmployeeId" INTEGER,
    "reviewerEmployeeId" INTEGER,
    "technologyId" INTEGER,
    "taskType" "HrmProjectTaskType" NOT NULL DEFAULT 'BACKEND_DEVELOPMENT',
    "priority" "HrmProjectPriority" NOT NULL DEFAULT 'MEDIUM',
    "startDate" TIMESTAMP(3),
    "dueDate" TIMESTAMP(3),
    "estimatedHours" DECIMAL(6,2),
    "actualHours" DECIMAL(6,2) NOT NULL DEFAULT 0,
    "status" "HrmProjectTaskStatus" NOT NULL DEFAULT 'TODO',
    "completionPercent" INTEGER NOT NULL DEFAULT 0,
    "attachments" JSONB,
    "createdById" INTEGER,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "hrm_project_tasks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrm_project_task_comments" (
    "id" SERIAL NOT NULL,
    "taskId" INTEGER NOT NULL,
    "authorUserId" INTEGER,
    "authorEmployeeId" INTEGER,
    "authorName" TEXT NOT NULL,
    "comment" TEXT NOT NULL,
    "attachments" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hrm_project_task_comments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrm_project_time_logs" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "projectId" INTEGER NOT NULL,
    "taskId" INTEGER NOT NULL,
    "employeeId" INTEGER NOT NULL,
    "hours" DECIMAL(6,2) NOT NULL,
    "workDate" TIMESTAMP(3) NOT NULL,
    "description" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hrm_project_time_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrm_project_documents" (
    "id" SERIAL NOT NULL,
    "projectId" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "documentType" "HrmProjectDocumentType" NOT NULL DEFAULT 'OTHER',
    "fileUrl" TEXT,
    "fileName" TEXT,
    "externalUrl" TEXT,
    "notes" TEXT,
    "uploadedById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "hrm_project_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrm_project_audit_logs" (
    "id" SERIAL NOT NULL,
    "projectId" INTEGER NOT NULL,
    "actorUserId" INTEGER,
    "actorLabel" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "details" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hrm_project_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "hrm_employee_skills_customerId_skillName_idx" ON "hrm_employee_skills"("customerId", "skillName");

-- CreateIndex
CREATE UNIQUE INDEX "hrm_employee_skills_employeeId_skillName_key" ON "hrm_employee_skills"("employeeId", "skillName");

-- CreateIndex
CREATE INDEX "hrm_technologies_customerId_category_idx" ON "hrm_technologies"("customerId", "category");

-- CreateIndex
CREATE UNIQUE INDEX "hrm_technologies_customerId_name_key" ON "hrm_technologies"("customerId", "name");

-- CreateIndex
CREATE INDEX "hrm_projects_customerId_status_isArchived_idx" ON "hrm_projects"("customerId", "status", "isArchived");

-- CreateIndex
CREATE INDEX "hrm_projects_projectManagerId_idx" ON "hrm_projects"("projectManagerId");

-- CreateIndex
CREATE INDEX "hrm_projects_teamId_idx" ON "hrm_projects"("teamId");

-- CreateIndex
CREATE INDEX "hrm_projects_deletedAt_idx" ON "hrm_projects"("deletedAt");

-- CreateIndex
CREATE UNIQUE INDEX "hrm_projects_customerId_code_key" ON "hrm_projects"("customerId", "code");

-- CreateIndex
CREATE INDEX "hrm_project_technologies_technologyId_idx" ON "hrm_project_technologies"("technologyId");

-- CreateIndex
CREATE UNIQUE INDEX "hrm_project_technologies_projectId_technologyId_key" ON "hrm_project_technologies"("projectId", "technologyId");

-- CreateIndex
CREATE INDEX "hrm_project_resource_requirements_projectId_idx" ON "hrm_project_resource_requirements"("projectId");

-- CreateIndex
CREATE INDEX "hrm_project_assignments_customerId_employeeId_isActive_idx" ON "hrm_project_assignments"("customerId", "employeeId", "isActive");

-- CreateIndex
CREATE INDEX "hrm_project_assignments_projectId_isActive_idx" ON "hrm_project_assignments"("projectId", "isActive");

-- CreateIndex
CREATE INDEX "hrm_project_milestones_projectId_status_dueDate_idx" ON "hrm_project_milestones"("projectId", "status", "dueDate");

-- CreateIndex
CREATE INDEX "hrm_project_tasks_customerId_projectId_status_idx" ON "hrm_project_tasks"("customerId", "projectId", "status");

-- CreateIndex
CREATE INDEX "hrm_project_tasks_assignedEmployeeId_status_idx" ON "hrm_project_tasks"("assignedEmployeeId", "status");

-- CreateIndex
CREATE INDEX "hrm_project_tasks_dueDate_idx" ON "hrm_project_tasks"("dueDate");

-- CreateIndex
CREATE INDEX "hrm_project_tasks_deletedAt_idx" ON "hrm_project_tasks"("deletedAt");

-- CreateIndex
CREATE INDEX "hrm_project_task_comments_taskId_createdAt_idx" ON "hrm_project_task_comments"("taskId", "createdAt");

-- CreateIndex
CREATE INDEX "hrm_project_time_logs_projectId_workDate_idx" ON "hrm_project_time_logs"("projectId", "workDate");

-- CreateIndex
CREATE INDEX "hrm_project_time_logs_taskId_idx" ON "hrm_project_time_logs"("taskId");

-- CreateIndex
CREATE INDEX "hrm_project_time_logs_employeeId_workDate_idx" ON "hrm_project_time_logs"("employeeId", "workDate");

-- CreateIndex
CREATE INDEX "hrm_project_documents_projectId_documentType_idx" ON "hrm_project_documents"("projectId", "documentType");

-- CreateIndex
CREATE INDEX "hrm_project_audit_logs_projectId_createdAt_idx" ON "hrm_project_audit_logs"("projectId", "createdAt");

-- CreateIndex
CREATE INDEX "candidate_applications_customerId_email_idx" ON "candidate_applications"("customerId", "email");

-- CreateIndex
CREATE INDEX "candidate_interviews_applicationId_createdAt_idx" ON "candidate_interviews"("applicationId", "createdAt");

-- CreateIndex
CREATE INDEX "candidate_notification_logs_applicationId_createdAt_idx" ON "candidate_notification_logs"("applicationId", "createdAt");

-- CreateIndex
CREATE INDEX "candidate_status_histories_applicationId_createdAt_idx" ON "candidate_status_histories"("applicationId", "createdAt");

-- CreateIndex
CREATE INDEX "office_expenses_projectId_idx" ON "office_expenses"("projectId");

-- CreateIndex
CREATE INDEX "recurring_office_expenses_projectId_idx" ON "recurring_office_expenses"("projectId");

-- AddForeignKey
ALTER TABLE "candidate_applications" ADD CONSTRAINT "candidate_applications_hiringFormId_fkey" FOREIGN KEY ("hiringFormId") REFERENCES "hiring_forms"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "candidate_interviews" ADD CONSTRAINT "candidate_interviews_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "candidate_applications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "candidate_status_histories" ADD CONSTRAINT "candidate_status_histories_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "candidate_applications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "candidate_notification_logs" ADD CONSTRAINT "candidate_notification_logs_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "candidate_applications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recurring_office_expenses" ADD CONSTRAINT "recurring_office_expenses_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "hrm_projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "office_expenses" ADD CONSTRAINT "office_expenses_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "hrm_projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_employee_skills" ADD CONSTRAINT "hrm_employee_skills_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_projects" ADD CONSTRAINT "hrm_projects_projectManagerId_fkey" FOREIGN KEY ("projectManagerId") REFERENCES "Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_projects" ADD CONSTRAINT "hrm_projects_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_technologies" ADD CONSTRAINT "hrm_project_technologies_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "hrm_projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_technologies" ADD CONSTRAINT "hrm_project_technologies_technologyId_fkey" FOREIGN KEY ("technologyId") REFERENCES "hrm_technologies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_resource_requirements" ADD CONSTRAINT "hrm_project_resource_requirements_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "hrm_projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_assignments" ADD CONSTRAINT "hrm_project_assignments_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "hrm_projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_assignments" ADD CONSTRAINT "hrm_project_assignments_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_assignments" ADD CONSTRAINT "hrm_project_assignments_requirementId_fkey" FOREIGN KEY ("requirementId") REFERENCES "hrm_project_resource_requirements"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_milestones" ADD CONSTRAINT "hrm_project_milestones_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "hrm_projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_tasks" ADD CONSTRAINT "hrm_project_tasks_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "hrm_projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_tasks" ADD CONSTRAINT "hrm_project_tasks_milestoneId_fkey" FOREIGN KEY ("milestoneId") REFERENCES "hrm_project_milestones"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_tasks" ADD CONSTRAINT "hrm_project_tasks_assignedEmployeeId_fkey" FOREIGN KEY ("assignedEmployeeId") REFERENCES "Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_tasks" ADD CONSTRAINT "hrm_project_tasks_reviewerEmployeeId_fkey" FOREIGN KEY ("reviewerEmployeeId") REFERENCES "Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_tasks" ADD CONSTRAINT "hrm_project_tasks_technologyId_fkey" FOREIGN KEY ("technologyId") REFERENCES "hrm_technologies"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_task_comments" ADD CONSTRAINT "hrm_project_task_comments_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "hrm_project_tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_time_logs" ADD CONSTRAINT "hrm_project_time_logs_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "hrm_projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_time_logs" ADD CONSTRAINT "hrm_project_time_logs_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "hrm_project_tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_time_logs" ADD CONSTRAINT "hrm_project_time_logs_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_documents" ADD CONSTRAINT "hrm_project_documents_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "hrm_projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrm_project_audit_logs" ADD CONSTRAINT "hrm_project_audit_logs_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "hrm_projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- RenameIndex
ALTER INDEX "candidate_applications_dedupe_idx" RENAME TO "candidate_applications_customerId_dedupeKey_idx";

-- RenameIndex
ALTER INDEX "candidate_applications_dept_idx" RENAME TO "candidate_applications_customerId_departmentId_idx";

-- RenameIndex
ALTER INDEX "candidate_applications_status_idx" RENAME TO "candidate_applications_customerId_interviewStatus_idx";

-- RenameIndex
ALTER INDEX "customer_password_reset_deliveries_customerId_resetRequestId_id" RENAME TO "customer_password_reset_deliveries_customerId_resetRequestI_idx";

-- RenameIndex
ALTER INDEX "daily_performance_reports_emailStatus_whatsappStatus_pushStatus" RENAME TO "daily_performance_reports_emailStatus_whatsappStatus_pushSt_idx";

-- RenameIndex
ALTER INDEX "data_capture_quota_histories_customerId_employeeId_createdAt_id" RENAME TO "data_capture_quota_histories_customerId_employeeId_createdA_idx";

-- RenameIndex
ALTER INDEX "hiring_forms_customer_idx" RENAME TO "hiring_forms_customerId_isActive_idx";

-- RenameIndex
ALTER INDEX "hrm_employee_monthly_report_versions_customerId_employeeId_year" RENAME TO "hrm_employee_monthly_report_versions_customerId_employeeId__idx";

-- RenameIndex
ALTER INDEX "meta_manual_payment_records_customerId_accountType_targetAccoun" RENAME TO "meta_manual_payment_records_customerId_accountType_targetAc_key";

-- RenameIndex
ALTER INDEX "telecaller_reward_ledgers_idx" RENAME TO "telecaller_reward_ledgers_customerId_employeeId_businessDat_idx";

-- RenameIndex
ALTER INDEX "telecaller_reward_ledgers_payroll_idx" RENAME TO "telecaller_reward_ledgers_customerId_employeeId_payrollYear_idx";

