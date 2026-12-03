-- CreateTable
CREATE TABLE "customer_password_reset_deliveries" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "userId" INTEGER NOT NULL,
    "resetRequestId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "recipient" TEXT NOT NULL,
    "templateName" TEXT NOT NULL,
    "providerMessageId" TEXT,
    "acceptanceStatus" TEXT NOT NULL,
    "deliveryStatus" TEXT,
    "failureReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "customer_password_reset_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "customer_password_reset_deliveries_customerId_resetRequestId_idx" ON "customer_password_reset_deliveries"("customerId", "resetRequestId");

-- CreateIndex
CREATE INDEX "customer_password_reset_deliveries_providerMessageId_idx" ON "customer_password_reset_deliveries"("providerMessageId");
