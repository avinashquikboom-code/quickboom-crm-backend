-- CreateTable
CREATE TABLE "payment_verification_settings" (
    "id" SERIAL NOT NULL,
    "singletonKey" TEXT NOT NULL DEFAULT 'DEFAULT',
    "restrictInvalidPayments" BOOLEAN NOT NULL DEFAULT false,
    "appStoreBundleId" TEXT,
    "appStoreEnvironment" TEXT NOT NULL DEFAULT 'PRODUCTION',
    "appStoreIssuerId" TEXT,
    "appStoreKeyId" TEXT,
    "appStorePrivateKeyEncrypted" TEXT,
    "updatedByUserId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_verification_settings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "payment_verification_settings_singletonKey_key" ON "payment_verification_settings"("singletonKey");
