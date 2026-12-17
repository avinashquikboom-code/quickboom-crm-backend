-- Make PosProposal.leadId optional so POS can create proposals directly for Customers without a Lead
ALTER TABLE "pos_proposals" ALTER COLUMN "leadId" DROP NOT NULL;
