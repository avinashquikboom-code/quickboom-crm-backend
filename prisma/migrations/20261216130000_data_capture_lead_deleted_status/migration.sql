-- Track CRM lead deletion on the originating Data Capture record (status stays a string: LEAD_DELETED).
ALTER TABLE "DataCapturePlace" ADD COLUMN "leadDeletedAt" TIMESTAMP(3);
ALTER TABLE "DataCapturePlace" ADD COLUMN "leadDeletedById" INTEGER;
ALTER TABLE "DataCapturePlace" ADD COLUMN "previousLeadIds" JSONB;
CREATE INDEX "DataCapturePlace_importedLeadId_idx" ON "DataCapturePlace"("importedLeadId");
