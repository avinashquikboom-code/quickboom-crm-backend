-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "OfficeExpenseType" AS ENUM ('FIXED', 'REGULAR');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "OfficeExpenseFrequency" AS ENUM ('MONTHLY', 'QUARTERLY', 'HALF_YEARLY', 'YEARLY');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "OfficeExpenseStatus" AS ENUM ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'PAID', 'REJECTED', 'CANCELLED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "OfficeExpenseConfigStatus" AS ENUM ('ACTIVE', 'PAUSED', 'DISCONTINUED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateTable
CREATE TABLE IF NOT EXISTS "office_expense_categories" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "expenseType" "OfficeExpenseType" NOT NULL,
    "description" TEXT,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "office_expense_categories_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "recurring_office_expenses" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "branchId" INTEGER,
    "categoryId" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "vendorName" TEXT,
    "amount" DECIMAL(12,2) NOT NULL,
    "frequency" "OfficeExpenseFrequency" NOT NULL DEFAULT 'MONTHLY',
    "startDate" TIMESTAMP(3) NOT NULL,
    "nextDueDate" TIMESTAMP(3) NOT NULL,
    "paymentMethod" TEXT,
    "status" "OfficeExpenseConfigStatus" NOT NULL DEFAULT 'ACTIVE',
    "notes" TEXT,
    "attachmentUrl" TEXT,
    "attachmentName" TEXT,
    "createdById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "recurring_office_expenses_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "office_expenses" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "branchId" INTEGER,
    "categoryId" INTEGER NOT NULL,
    "recurringConfigId" INTEGER,
    "periodKey" TEXT,
    "expenseType" "OfficeExpenseType" NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "vendorName" TEXT,
    "amount" DECIMAL(12,2) NOT NULL,
    "expenseDate" TIMESTAMP(3) NOT NULL,
    "dueDate" TIMESTAMP(3),
    "status" "OfficeExpenseStatus" NOT NULL DEFAULT 'DRAFT',
    "paymentMethod" TEXT,
    "paidByName" TEXT,
    "paidAmount" DECIMAL(12,2),
    "paymentReference" TEXT,
    "paidAt" TIMESTAMP(3),
    "paidByUserId" INTEGER,
    "attachmentUrl" TEXT,
    "attachmentName" TEXT,
    "notes" TEXT,
    "submittedAt" TIMESTAMP(3),
    "approvedById" INTEGER,
    "approvedAt" TIMESTAMP(3),
    "rejectedById" INTEGER,
    "rejectedAt" TIMESTAMP(3),
    "rejectionReason" TEXT,
    "createdById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "office_expenses_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "office_expense_audit_logs" (
    "id" SERIAL NOT NULL,
    "expenseId" INTEGER NOT NULL,
    "action" TEXT NOT NULL,
    "previousStatus" "OfficeExpenseStatus",
    "newStatus" "OfficeExpenseStatus",
    "actorUserId" INTEGER,
    "actorLabel" TEXT NOT NULL,
    "referenceId" TEXT,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "office_expense_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "office_expense_categories_customerId_expenseType_name_key" ON "office_expense_categories"("customerId", "expenseType", "name");
CREATE INDEX IF NOT EXISTS "office_expense_categories_customerId_expenseType_idx" ON "office_expense_categories"("customerId", "expenseType");

CREATE INDEX IF NOT EXISTS "recurring_office_expenses_customerId_status_nextDueDate_idx" ON "recurring_office_expenses"("customerId", "status", "nextDueDate");
CREATE INDEX IF NOT EXISTS "recurring_office_expenses_branchId_idx" ON "recurring_office_expenses"("branchId");
CREATE INDEX IF NOT EXISTS "recurring_office_expenses_deletedAt_idx" ON "recurring_office_expenses"("deletedAt");

CREATE UNIQUE INDEX IF NOT EXISTS "office_expenses_recurringConfigId_periodKey_key" ON "office_expenses"("recurringConfigId", "periodKey");
CREATE INDEX IF NOT EXISTS "office_expenses_customerId_expenseType_status_idx" ON "office_expenses"("customerId", "expenseType", "status");
CREATE INDEX IF NOT EXISTS "office_expenses_customerId_expenseDate_idx" ON "office_expenses"("customerId", "expenseDate");
CREATE INDEX IF NOT EXISTS "office_expenses_customerId_dueDate_idx" ON "office_expenses"("customerId", "dueDate");
CREATE INDEX IF NOT EXISTS "office_expenses_branchId_idx" ON "office_expenses"("branchId");
CREATE INDEX IF NOT EXISTS "office_expenses_createdById_idx" ON "office_expenses"("createdById");
CREATE INDEX IF NOT EXISTS "office_expenses_deletedAt_idx" ON "office_expenses"("deletedAt");

CREATE INDEX IF NOT EXISTS "office_expense_audit_logs_expenseId_createdAt_idx" ON "office_expense_audit_logs"("expenseId", "createdAt");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "recurring_office_expenses" ADD CONSTRAINT "recurring_office_expenses_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "office_expense_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "office_expenses" ADD CONSTRAINT "office_expenses_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "office_expense_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "office_expenses" ADD CONSTRAINT "office_expenses_recurringConfigId_fkey" FOREIGN KEY ("recurringConfigId") REFERENCES "recurring_office_expenses"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "office_expense_audit_logs" ADD CONSTRAINT "office_expense_audit_logs_expenseId_fkey" FOREIGN KEY ("expenseId") REFERENCES "office_expenses"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
