-- CreateEnum
CREATE TYPE "OfficeExpenseAllocationScope" AS ENUM ('UNALLOCATED', 'PROJECT_SPECIFIC', 'ALL_PROJECTS', 'SELECTED_PROJECTS');

-- CreateEnum
CREATE TYPE "OfficeExpenseAllocationMethod" AS ENUM ('EQUAL', 'PERCENTAGE', 'CUSTOM_AMOUNT');

-- AlterTable
ALTER TABLE "office_expenses" ADD COLUMN     "allocationMethod" "OfficeExpenseAllocationMethod",
ADD COLUMN     "allocationScope" "OfficeExpenseAllocationScope" NOT NULL DEFAULT 'UNALLOCATED';

-- AlterTable
ALTER TABLE "recurring_office_expenses" ADD COLUMN     "allocationConfig" JSONB,
ADD COLUMN     "allocationMethod" "OfficeExpenseAllocationMethod",
ADD COLUMN     "allocationScope" "OfficeExpenseAllocationScope" NOT NULL DEFAULT 'UNALLOCATED';

-- CreateTable
CREATE TABLE "office_expense_project_allocations" (
    "id" SERIAL NOT NULL,
    "expenseId" INTEGER NOT NULL,
    "projectId" INTEGER NOT NULL,
    "allocationPercent" DECIMAL(5,2),
    "allocatedAmount" DECIMAL(12,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "office_expense_project_allocations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "office_expense_project_allocations_projectId_idx" ON "office_expense_project_allocations"("projectId");

-- CreateIndex
CREATE INDEX "office_expense_project_allocations_expenseId_idx" ON "office_expense_project_allocations"("expenseId");

-- CreateIndex
CREATE UNIQUE INDEX "office_expense_project_allocations_expenseId_projectId_key" ON "office_expense_project_allocations"("expenseId", "projectId");

-- AddForeignKey
ALTER TABLE "office_expense_project_allocations" ADD CONSTRAINT "office_expense_project_allocations_expenseId_fkey" FOREIGN KEY ("expenseId") REFERENCES "office_expenses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "office_expense_project_allocations" ADD CONSTRAINT "office_expense_project_allocations_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "hrm_projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

