CREATE TABLE "customer_whatsapp_deliveries" (
    "id" SERIAL NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "eventKey" TEXT NOT NULL,
    "customerId" INTEGER NOT NULL,
    "subscriptionId" INTEGER,
    "workId" INTEGER,
    "templateName" TEXT,
    "recipient" TEXT,
    "params" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "providerMessageId" TEXT,
    "errorCode" TEXT,
    "error" TEXT,
    "retryable" BOOLEAN NOT NULL DEFAULT false,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "customer_whatsapp_deliveries_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "customer_whatsapp_deliveries_idempotencyKey_key" ON "customer_whatsapp_deliveries"("idempotencyKey");
CREATE INDEX "customer_whatsapp_deliveries_customerId_idx" ON "customer_whatsapp_deliveries"("customerId");
CREATE INDEX "customer_whatsapp_deliveries_providerMessageId_idx" ON "customer_whatsapp_deliveries"("providerMessageId");
CREATE INDEX "customer_whatsapp_deliveries_status_idx" ON "customer_whatsapp_deliveries"("status");
