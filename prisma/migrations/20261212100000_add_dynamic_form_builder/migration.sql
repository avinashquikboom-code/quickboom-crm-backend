-- CreateEnum
DO $$ BEGIN
    CREATE TYPE "DynamicFormStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'CLOSED', 'ARCHIVED');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

-- CreateEnum
DO $$ BEGIN
    CREATE TYPE "DynamicFormSubmissionStatus" AS ENUM ('PENDING', 'UNDER_REVIEW', 'SHORTLISTED', 'APPROVED', 'REJECTED', 'ARCHIVED');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

-- CreateTable
CREATE TABLE IF NOT EXISTS "dynamic_forms" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "description" TEXT,
    "category" TEXT NOT NULL DEFAULT 'General',
    "formType" TEXT NOT NULL DEFAULT 'General',
    "status" "DynamicFormStatus" NOT NULL DEFAULT 'DRAFT',
    "isTemplate" BOOLEAN NOT NULL DEFAULT false,
    "layoutMode" TEXT NOT NULL DEFAULT 'SINGLE_PAGE',
    "activeVersionId" INTEGER,
    "draftVersionId" INTEGER,
    "submissionCount" INTEGER NOT NULL DEFAULT 0,
    "viewCount" INTEGER NOT NULL DEFAULT 0,
    "settingsJson" JSONB NOT NULL DEFAULT '{}',
    "designJson" JSONB NOT NULL DEFAULT '{}',
    "createdById" INTEGER,
    "updatedById" INTEGER,
    "publishedAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "dynamic_forms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "dynamic_form_versions" (
    "id" SERIAL NOT NULL,
    "formId" INTEGER NOT NULL,
    "versionNumber" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "layoutMode" TEXT NOT NULL DEFAULT 'SINGLE_PAGE',
    "settingsJson" JSONB NOT NULL DEFAULT '{}',
    "designJson" JSONB NOT NULL DEFAULT '{}',
    "isPublished" BOOLEAN NOT NULL DEFAULT false,
    "createdById" INTEGER,
    "publishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dynamic_form_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "dynamic_form_sections" (
    "id" SERIAL NOT NULL,
    "versionId" INTEGER NOT NULL,
    "sectionKey" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "orderIndex" INTEGER NOT NULL DEFAULT 0,
    "isCollapsible" BOOLEAN NOT NULL DEFAULT false,
    "isVisible" BOOLEAN NOT NULL DEFAULT true,
    "conditionalLogic" JSONB,
    "settingsJson" JSONB NOT NULL DEFAULT '{}',

    CONSTRAINT "dynamic_form_sections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "dynamic_form_fields" (
    "id" SERIAL NOT NULL,
    "versionId" INTEGER NOT NULL,
    "sectionId" INTEGER,
    "fieldKey" TEXT NOT NULL,
    "fieldType" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "placeholder" TEXT,
    "helpText" TEXT,
    "description" TEXT,
    "isRequired" BOOLEAN NOT NULL DEFAULT false,
    "defaultValue" TEXT,
    "optionsJson" JSONB,
    "validationJson" JSONB NOT NULL DEFAULT '{}',
    "conditionalLogic" JSONB,
    "width" TEXT NOT NULL DEFAULT 'full',
    "orderIndex" INTEGER NOT NULL DEFAULT 0,
    "isHidden" BOOLEAN NOT NULL DEFAULT false,
    "isReadOnly" BOOLEAN NOT NULL DEFAULT false,
    "settingsJson" JSONB NOT NULL DEFAULT '{}',

    CONSTRAINT "dynamic_form_fields_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "dynamic_form_submissions" (
    "id" SERIAL NOT NULL,
    "submissionCode" TEXT NOT NULL,
    "formId" INTEGER NOT NULL,
    "versionId" INTEGER NOT NULL,
    "customerId" INTEGER NOT NULL,
    "status" "DynamicFormSubmissionStatus" NOT NULL DEFAULT 'PENDING',
    "answersJson" JSONB NOT NULL,
    "consentJson" JSONB NOT NULL DEFAULT '{}',
    "metadataJson" JSONB NOT NULL DEFAULT '{}',
    "submittedByName" TEXT,
    "submittedByEmail" TEXT,
    "submittedByPhone" TEXT,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "dynamic_form_submissions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "dynamic_form_submission_files" (
    "id" SERIAL NOT NULL,
    "submissionId" INTEGER NOT NULL,
    "fieldKey" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "fileSize" INTEGER NOT NULL,
    "storageKey" TEXT NOT NULL,
    "storageUrl" TEXT NOT NULL,
    "isPrivate" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dynamic_form_submission_files_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "dynamic_form_submission_notes" (
    "id" SERIAL NOT NULL,
    "submissionId" INTEGER NOT NULL,
    "authorUserId" INTEGER,
    "authorName" TEXT NOT NULL,
    "note" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dynamic_form_submission_notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "dynamic_form_assignments" (
    "id" SERIAL NOT NULL,
    "submissionId" INTEGER NOT NULL,
    "employeeId" INTEGER NOT NULL,
    "assignedById" INTEGER,
    "note" TEXT,
    "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dynamic_form_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "dynamic_form_templates" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "formType" TEXT NOT NULL,
    "description" TEXT,
    "isSystem" BOOLEAN NOT NULL DEFAULT false,
    "schemaJson" JSONB NOT NULL,
    "designJson" JSONB NOT NULL DEFAULT '{}',
    "settingsJson" JSONB NOT NULL DEFAULT '{}',
    "createdById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "dynamic_form_templates_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "dynamic_forms_slug_key" ON "dynamic_forms"("slug");
CREATE INDEX IF NOT EXISTS "dynamic_forms_customerId_status_idx" ON "dynamic_forms"("customerId", "status");
CREATE INDEX IF NOT EXISTS "dynamic_forms_customerId_category_idx" ON "dynamic_forms"("customerId", "category");
CREATE INDEX IF NOT EXISTS "dynamic_forms_slug_idx" ON "dynamic_forms"("slug");

CREATE UNIQUE INDEX IF NOT EXISTS "dynamic_form_versions_formId_versionNumber_key" ON "dynamic_form_versions"("formId", "versionNumber");
CREATE INDEX IF NOT EXISTS "dynamic_form_versions_formId_isPublished_idx" ON "dynamic_form_versions"("formId", "isPublished");

CREATE INDEX IF NOT EXISTS "dynamic_form_sections_versionId_orderIndex_idx" ON "dynamic_form_sections"("versionId", "orderIndex");

CREATE INDEX IF NOT EXISTS "dynamic_form_fields_versionId_orderIndex_idx" ON "dynamic_form_fields"("versionId", "orderIndex");
CREATE INDEX IF NOT EXISTS "dynamic_form_fields_sectionId_orderIndex_idx" ON "dynamic_form_fields"("sectionId", "orderIndex");

CREATE UNIQUE INDEX IF NOT EXISTS "dynamic_form_submissions_submissionCode_key" ON "dynamic_form_submissions"("submissionCode");
CREATE INDEX IF NOT EXISTS "dynamic_form_submissions_formId_status_submittedAt_idx" ON "dynamic_form_submissions"("formId", "status", "submittedAt");
CREATE INDEX IF NOT EXISTS "dynamic_form_submissions_customerId_submittedAt_idx" ON "dynamic_form_submissions"("customerId", "submittedAt");
CREATE INDEX IF NOT EXISTS "dynamic_form_submissions_submittedByEmail_idx" ON "dynamic_form_submissions"("submittedByEmail");

CREATE INDEX IF NOT EXISTS "dynamic_form_submission_files_submissionId_fieldKey_idx" ON "dynamic_form_submission_files"("submissionId", "fieldKey");

CREATE INDEX IF NOT EXISTS "dynamic_form_submission_notes_submissionId_createdAt_idx" ON "dynamic_form_submission_notes"("submissionId", "createdAt");

CREATE INDEX IF NOT EXISTS "dynamic_form_assignments_submissionId_assignedAt_idx" ON "dynamic_form_assignments"("submissionId", "assignedAt");
CREATE INDEX IF NOT EXISTS "dynamic_form_assignments_employeeId_assignedAt_idx" ON "dynamic_form_assignments"("employeeId", "assignedAt");

CREATE UNIQUE INDEX IF NOT EXISTS "dynamic_form_templates_slug_key" ON "dynamic_form_templates"("slug");
CREATE INDEX IF NOT EXISTS "dynamic_form_templates_customerId_category_idx" ON "dynamic_form_templates"("customerId", "category");
CREATE INDEX IF NOT EXISTS "dynamic_form_templates_isSystem_idx" ON "dynamic_form_templates"("isSystem");

-- AddForeignKey
ALTER TABLE "dynamic_forms" ADD CONSTRAINT "dynamic_forms_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "dynamic_forms" ADD CONSTRAINT "dynamic_forms_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "dynamic_form_versions" ADD CONSTRAINT "dynamic_form_versions_formId_fkey" FOREIGN KEY ("formId") REFERENCES "dynamic_forms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "dynamic_form_sections" ADD CONSTRAINT "dynamic_form_sections_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "dynamic_form_versions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "dynamic_form_fields" ADD CONSTRAINT "dynamic_form_fields_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "dynamic_form_versions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "dynamic_form_fields" ADD CONSTRAINT "dynamic_form_fields_sectionId_fkey" FOREIGN KEY ("sectionId") REFERENCES "dynamic_form_sections"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "dynamic_form_submissions" ADD CONSTRAINT "dynamic_form_submissions_formId_fkey" FOREIGN KEY ("formId") REFERENCES "dynamic_forms"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "dynamic_form_submissions" ADD CONSTRAINT "dynamic_form_submissions_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "dynamic_form_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "dynamic_form_submissions" ADD CONSTRAINT "dynamic_form_submissions_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "dynamic_form_submission_files" ADD CONSTRAINT "dynamic_form_submission_files_submissionId_fkey" FOREIGN KEY ("submissionId") REFERENCES "dynamic_form_submissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "dynamic_form_submission_notes" ADD CONSTRAINT "dynamic_form_submission_notes_submissionId_fkey" FOREIGN KEY ("submissionId") REFERENCES "dynamic_form_submissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "dynamic_form_submission_notes" ADD CONSTRAINT "dynamic_form_submission_notes_authorUserId_fkey" FOREIGN KEY ("authorUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "dynamic_form_assignments" ADD CONSTRAINT "dynamic_form_assignments_submissionId_fkey" FOREIGN KEY ("submissionId") REFERENCES "dynamic_form_submissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "dynamic_form_assignments" ADD CONSTRAINT "dynamic_form_assignments_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "dynamic_form_assignments" ADD CONSTRAINT "dynamic_form_assignments_assignedById_fkey" FOREIGN KEY ("assignedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
