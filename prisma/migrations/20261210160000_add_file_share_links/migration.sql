-- AlterEnum
ALTER TYPE "FileSharePermission" ADD VALUE 'EDIT';

-- CreateTable
CREATE TABLE "file_share_links" (
    "id" SERIAL NOT NULL,
    "fileId" INTEGER NOT NULL,
    "tenantId" INTEGER,
    "tokenHash" VARCHAR(128) NOT NULL,
    "tokenPrefix" VARCHAR(16) NOT NULL,
    "permission" "FileSharePermission" NOT NULL DEFAULT 'DOWNLOAD',
    "accessStatus" "FileShareAccessStatus" NOT NULL DEFAULT 'ACTIVE',
    "expiresAt" TIMESTAMP(3),
    "createdById" INTEGER,
    "createdByName" VARCHAR(255),
    "revokedAt" TIMESTAMP(3),
    "revokedById" INTEGER,
    "accessCount" INTEGER NOT NULL DEFAULT 0,
    "lastAccessedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "file_share_links_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "file_share_links_tokenHash_key" ON "file_share_links"("tokenHash");

-- CreateIndex
CREATE INDEX "file_share_links_tokenPrefix_idx" ON "file_share_links"("tokenPrefix");

-- CreateIndex
CREATE INDEX "file_share_links_fileId_accessStatus_idx" ON "file_share_links"("fileId", "accessStatus");

-- CreateIndex
CREATE INDEX "file_share_links_tenantId_accessStatus_idx" ON "file_share_links"("tenantId", "accessStatus");

-- AddForeignKey
ALTER TABLE "file_share_links" ADD CONSTRAINT "file_share_links_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "stored_files"("id") ON DELETE CASCADE ON UPDATE CASCADE;
