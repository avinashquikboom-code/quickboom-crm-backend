-- Admin-editable business purchase date. NULL falls back to createdAt; createdAt is never changed.
ALTER TABLE "customer_subscriptions" ADD COLUMN IF NOT EXISTS "purchaseDate" TIMESTAMP(3);

CREATE TABLE IF NOT EXISTS "subscription_purchase_date_history" (
    "id" SERIAL NOT NULL,
    "subscriptionId" INTEGER NOT NULL,
    "customerId" INTEGER NOT NULL,
    "previousDate" TIMESTAMP(3),
    "newDate" TIMESTAMP(3) NOT NULL,
    "reason" TEXT,
    "updatedById" INTEGER,
    "updatedByName" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subscription_purchase_date_history_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "subscription_purchase_date_history_subscriptionId_idx" ON "subscription_purchase_date_history"("subscriptionId");
CREATE INDEX IF NOT EXISTS "subscription_purchase_date_history_customerId_idx" ON "subscription_purchase_date_history"("customerId");
