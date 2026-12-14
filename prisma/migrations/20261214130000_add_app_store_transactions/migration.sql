-- CreateTable
CREATE TABLE "app_store_transactions" (
    "id" SERIAL NOT NULL,
    "transactionId" TEXT NOT NULL,
    "originalTransactionId" TEXT,
    "productId" TEXT NOT NULL,
    "bundleId" TEXT NOT NULL,
    "environment" TEXT NOT NULL,
    "purchaseType" TEXT NOT NULL,
    "verificationStatus" TEXT NOT NULL,
    "verificationMode" TEXT NOT NULL,
    "customerId" INTEGER NOT NULL,
    "paymentHistoryId" INTEGER,
    "purchaseDate" TIMESTAMP(3),
    "expiresDate" TIMESTAMP(3),
    "signedTransactionInfo" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "app_store_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "app_store_transactions_transactionId_key" ON "app_store_transactions"("transactionId");

-- CreateIndex
CREATE INDEX "app_store_transactions_customerId_idx" ON "app_store_transactions"("customerId");
