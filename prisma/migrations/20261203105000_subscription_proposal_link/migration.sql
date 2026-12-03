-- Link CustomerSubscription to originating LeadPlanProposal for traceability
ALTER TABLE "customer_subscriptions" ADD COLUMN IF NOT EXISTS "proposalId" INTEGER;
CREATE INDEX IF NOT EXISTS "customer_subscriptions_proposalId_idx" ON "customer_subscriptions"("proposalId");
