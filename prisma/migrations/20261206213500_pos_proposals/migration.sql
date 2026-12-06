-- Create POS Proposal and POS Proposal Items tables
CREATE TABLE IF NOT EXISTS "pos_proposals" (
  "id" SERIAL NOT NULL,
  "proposalNumber" TEXT NOT NULL,
  "tenantId" INTEGER NOT NULL,
  "leadId" INTEGER NOT NULL,
  "linkedCustomerId" INTEGER,
  "customerName" TEXT NOT NULL,
  "customerPhone" TEXT,
  "customerEmail" TEXT,
  "posDate" TIMESTAMP(3) NOT NULL,
  "packageStartDate" TIMESTAMP(3),
  "packageEndDate" TIMESTAMP(3),
  "subtotal" DOUBLE PRECISION NOT NULL,
  "discountType" TEXT NOT NULL DEFAULT 'PERCENTAGE',
  "discountValue" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "discountAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "netTotal" DOUBLE PRECISION NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'INR',
  "notes" TEXT,
  "status" TEXT NOT NULL DEFAULT 'DRAFT',
  "idempotencyKey" TEXT,
  "createdById" INTEGER,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "deletedAt" TIMESTAMP(3),

  CONSTRAINT "pos_proposals_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "pos_proposals_proposalNumber_key" UNIQUE ("proposalNumber"),
  CONSTRAINT "pos_proposals_idempotencyKey_key" UNIQUE ("idempotencyKey"),
  CONSTRAINT "pos_proposals_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "pos_proposals_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "pos_proposals_linkedCustomerId_fkey" FOREIGN KEY ("linkedCustomerId") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "pos_proposals_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "pos_proposals_tenantId_createdAt_idx" ON "pos_proposals"("tenantId", "createdAt");
CREATE INDEX IF NOT EXISTS "pos_proposals_leadId_idx" ON "pos_proposals"("leadId");
CREATE INDEX IF NOT EXISTS "pos_proposals_linkedCustomerId_idx" ON "pos_proposals"("linkedCustomerId");
CREATE INDEX IF NOT EXISTS "pos_proposals_status_idx" ON "pos_proposals"("status");
CREATE INDEX IF NOT EXISTS "pos_proposals_deletedAt_idx" ON "pos_proposals"("deletedAt");

CREATE TABLE IF NOT EXISTS "pos_proposal_items" (
  "id" SERIAL NOT NULL,
  "proposalId" INTEGER NOT NULL,
  "planId" INTEGER,
  "planName" TEXT NOT NULL,
  "planType" TEXT NOT NULL DEFAULT 'MONTHLY',
  "quantity" INTEGER NOT NULL DEFAULT 1,
  "unitPrice" DOUBLE PRECISION NOT NULL,
  "lineTotal" DOUBLE PRECISION NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "pos_proposal_items_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "pos_proposal_items_proposalId_fkey" FOREIGN KEY ("proposalId") REFERENCES "pos_proposals"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "pos_proposal_items_planId_fkey" FOREIGN KEY ("planId") REFERENCES "Plan"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "pos_proposal_items_proposalId_idx" ON "pos_proposal_items"("proposalId");
CREATE INDEX IF NOT EXISTS "pos_proposal_items_planId_idx" ON "pos_proposal_items"("planId");
