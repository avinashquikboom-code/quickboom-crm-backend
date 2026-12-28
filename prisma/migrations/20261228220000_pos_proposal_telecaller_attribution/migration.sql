ALTER TABLE "pos_proposals" ADD COLUMN IF NOT EXISTS "assignedEmployeeId" INTEGER;
CREATE INDEX IF NOT EXISTS "pos_proposals_assignedEmployeeId_idx" ON "pos_proposals"("assignedEmployeeId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'pos_proposals_assignedEmployeeId_fkey'
  ) THEN
    ALTER TABLE "pos_proposals"
      ADD CONSTRAINT "pos_proposals_assignedEmployeeId_fkey"
      FOREIGN KEY ("assignedEmployeeId") REFERENCES "Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "posProposalId" INTEGER;
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "assignedEmployeeId" INTEGER;
CREATE INDEX IF NOT EXISTS "Invoice_posProposalId_idx" ON "Invoice"("posProposalId");
CREATE INDEX IF NOT EXISTS "Invoice_assignedEmployeeId_idx" ON "Invoice"("assignedEmployeeId");

ALTER TABLE "commissions" ADD COLUMN IF NOT EXISTS "pos_proposal_id" INTEGER;
ALTER TABLE "commissions" ADD COLUMN IF NOT EXISTS "invoice_id" INTEGER;
CREATE INDEX IF NOT EXISTS "commissions_pos_proposal_id_idx" ON "commissions"("pos_proposal_id");
CREATE INDEX IF NOT EXISTS "commissions_invoice_id_idx" ON "commissions"("invoice_id");
