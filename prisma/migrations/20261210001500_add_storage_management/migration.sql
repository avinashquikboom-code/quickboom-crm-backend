-- CreateEnum
CREATE TYPE "StorageFileCategory" AS ENUM ('PDF', 'WORD', 'EXCEL', 'POWERPOINT', 'IMAGE', 'ARCHIVE', 'TEXT', 'AUDIO', 'VIDEO', 'OTHER');

-- CreateEnum
CREATE TYPE "FileSharePermission" AS ENUM ('VIEW', 'PREVIEW', 'DOWNLOAD');

-- CreateEnum
CREATE TYPE "FileShareAccessStatus" AS ENUM ('ACTIVE', 'REVOKED', 'EXPIRED');

-- CreateTable
CREATE TABLE "storage_folders" (
    "id" SERIAL NOT NULL,
    "name" VARCHAR(255) NOT NULL,
    "parentId" INTEGER,
    "tenantId" INTEGER,
    "createdById" INTEGER,
    "createdByName" VARCHAR(255),
    "isDeleted" BOOLEAN NOT NULL DEFAULT false,
    "deletedAt" TIMESTAMP(3),
    "deletedById" INTEGER,
    "deletedByName" VARCHAR(255),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "storage_folders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stored_files" (
    "id" SERIAL NOT NULL,
    "fileUuid" VARCHAR(64) NOT NULL,
    "originalName" VARCHAR(255) NOT NULL,
    "storedName" VARCHAR(255) NOT NULL,
    "extension" VARCHAR(32) NOT NULL,
    "mimeType" VARCHAR(255) NOT NULL,
    "detectedMimeType" VARCHAR(255),
    "fileCategory" "StorageFileCategory" NOT NULL DEFAULT 'OTHER',
    "sizeBytes" BIGINT NOT NULL,
    "storageKey" VARCHAR(512) NOT NULL,
    "storageProvider" VARCHAR(32) NOT NULL DEFAULT 'S3',
    "isEncrypted" BOOLEAN NOT NULL DEFAULT false,
    "folderId" INTEGER,
    "tenantId" INTEGER,
    "uploadedById" INTEGER,
    "uploadedByName" VARCHAR(255),
    "isPasswordProtected" BOOLEAN NOT NULL DEFAULT false,
    "passwordHash" VARCHAR(512),
    "passwordUpdatedAt" TIMESTAMP(3),
    "passwordFailedAttempts" INTEGER NOT NULL DEFAULT 0,
    "passwordLockedUntil" TIMESTAMP(3),
    "isDeleted" BOOLEAN NOT NULL DEFAULT false,
    "deletedAt" TIMESTAMP(3),
    "deletedById" INTEGER,
    "deletedByName" VARCHAR(255),
    "permanentlyDeletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "stored_files_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "file_shares" (
    "id" SERIAL NOT NULL,
    "fileId" INTEGER,
    "folderId" INTEGER,
    "tenantId" INTEGER,
    "sharedById" INTEGER,
    "sharedByName" VARCHAR(255),
    "sharedWithEmployeeId" INTEGER NOT NULL,
    "permission" "FileSharePermission" NOT NULL DEFAULT 'DOWNLOAD',
    "accessStatus" "FileShareAccessStatus" NOT NULL DEFAULT 'ACTIVE',
    "expiresAt" TIMESTAMP(3),
    "lastAccessedAt" TIMESTAMP(3),
    "notificationStatus" VARCHAR(32),
    "notificationError" TEXT,
    "revokedAt" TIMESTAMP(3),
    "revokedById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "file_shares_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "file_access_logs" (
    "id" SERIAL NOT NULL,
    "fileId" INTEGER,
    "folderId" INTEGER,
    "tenantId" INTEGER,
    "actorUserId" INTEGER,
    "actorEmployeeId" INTEGER,
    "actorName" VARCHAR(255),
    "actorRole" VARCHAR(64),
    "action" VARCHAR(64) NOT NULL,
    "ipAddress" VARCHAR(64),
    "details" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "file_access_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "storage_folders_tenantId_parentId_isDeleted_idx" ON "storage_folders"("tenantId", "parentId", "isDeleted");

-- CreateIndex
CREATE INDEX "storage_folders_tenantId_isDeleted_deletedAt_idx" ON "storage_folders"("tenantId", "isDeleted", "deletedAt");

-- CreateIndex
CREATE UNIQUE INDEX "stored_files_fileUuid_key" ON "stored_files"("fileUuid");

-- CreateIndex
CREATE UNIQUE INDEX "stored_files_storageKey_key" ON "stored_files"("storageKey");

-- CreateIndex
CREATE INDEX "stored_files_tenantId_folderId_isDeleted_permanentlyDeleted_idx" ON "stored_files"("tenantId", "folderId", "isDeleted", "permanentlyDeletedAt");

-- CreateIndex
CREATE INDEX "stored_files_tenantId_isDeleted_permanentlyDeletedAt_idx" ON "stored_files"("tenantId", "isDeleted", "permanentlyDeletedAt");

-- CreateIndex
CREATE INDEX "stored_files_tenantId_fileCategory_isDeleted_idx" ON "stored_files"("tenantId", "fileCategory", "isDeleted");

-- CreateIndex
CREATE INDEX "file_shares_sharedWithEmployeeId_accessStatus_idx" ON "file_shares"("sharedWithEmployeeId", "accessStatus");

-- CreateIndex
CREATE INDEX "file_shares_fileId_accessStatus_idx" ON "file_shares"("fileId", "accessStatus");

-- CreateIndex
CREATE INDEX "file_shares_folderId_accessStatus_idx" ON "file_shares"("folderId", "accessStatus");

-- CreateIndex
CREATE INDEX "file_shares_tenantId_accessStatus_idx" ON "file_shares"("tenantId", "accessStatus");

-- CreateIndex
CREATE INDEX "file_access_logs_fileId_createdAt_idx" ON "file_access_logs"("fileId", "createdAt");

-- CreateIndex
CREATE INDEX "file_access_logs_folderId_createdAt_idx" ON "file_access_logs"("folderId", "createdAt");

-- CreateIndex
CREATE INDEX "file_access_logs_tenantId_createdAt_idx" ON "file_access_logs"("tenantId", "createdAt");

-- AddForeignKey
ALTER TABLE "storage_folders" ADD CONSTRAINT "storage_folders_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "storage_folders"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "stored_files" ADD CONSTRAINT "stored_files_folderId_fkey" FOREIGN KEY ("folderId") REFERENCES "storage_folders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "file_shares" ADD CONSTRAINT "file_shares_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "stored_files"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "file_shares" ADD CONSTRAINT "file_shares_folderId_fkey" FOREIGN KEY ("folderId") REFERENCES "storage_folders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "file_access_logs" ADD CONSTRAINT "file_access_logs_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "stored_files"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "file_access_logs" ADD CONSTRAINT "file_access_logs_folderId_fkey" FOREIGN KEY ("folderId") REFERENCES "storage_folders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

