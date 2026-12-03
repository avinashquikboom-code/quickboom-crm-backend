-- CreateTable
CREATE TABLE "meta_billing_connections" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "metaUserId" TEXT,
    "metaUserName" TEXT,
    "businessId" TEXT NOT NULL,
    "businessName" TEXT,
    "encryptedAccessToken" TEXT NOT NULL,
    "tokenExpiresAt" TIMESTAMP(3),
    "grantedScopes" JSONB,
    "missingScopes" JSONB,
    "status" TEXT NOT NULL DEFAULT 'CONNECTED',
    "lastSyncedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "connectedByUserId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "meta_billing_connections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "meta_billing_waba_accounts" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "connectionId" INTEGER NOT NULL,
    "businessId" TEXT NOT NULL,
    "wabaId" TEXT NOT NULL,
    "wabaName" TEXT,
    "currency" TEXT,
    "timezoneId" TEXT,
    "accountReviewStatus" TEXT,
    "billingArrangement" TEXT DEFAULT 'DIRECT_META_BILLING',
    "onBehalfOfInfo" JSONB,
    "phoneNumbers" JSONB,
    "authorizationStatus" TEXT NOT NULL DEFAULT 'AUTHORIZED',
    "lastSyncedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "meta_billing_waba_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "meta_billing_ad_accounts" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "connectionId" INTEGER NOT NULL,
    "businessId" TEXT NOT NULL,
    "adAccountId" TEXT NOT NULL,
    "actId" TEXT NOT NULL,
    "adAccountName" TEXT,
    "currency" TEXT,
    "timezoneName" TEXT,
    "accountStatus" INTEGER,
    "disableReason" INTEGER,
    "billingType" TEXT NOT NULL DEFAULT 'UNKNOWN',
    "isPrepayAccount" BOOLEAN NOT NULL DEFAULT false,
    "availableFunds" DOUBLE PRECISION,
    "outstandingAmount" DOUBLE PRECISION,
    "amountSpent" DOUBLE PRECISION,
    "spendCap" DOUBLE PRECISION,
    "fundingSourceDisplay" TEXT,
    "fundingSourceType" INTEGER,
    "authorizationStatus" TEXT NOT NULL DEFAULT 'AUTHORIZED',
    "lastSyncedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "meta_billing_ad_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "meta_manual_payment_records" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "connectionId" INTEGER,
    "metaBusinessId" TEXT NOT NULL,
    "accountType" TEXT NOT NULL,
    "targetAccountId" TEXT NOT NULL,
    "targetAccountName" TEXT,
    "paymentPurpose" TEXT NOT NULL,
    "amount" DOUBLE PRECISION NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "paymentDate" TIMESTAMP(3) NOT NULL,
    "metaTransactionRef" TEXT,
    "evidenceUrl" TEXT,
    "submittedByUserId" INTEGER NOT NULL,
    "submittedByName" TEXT,
    "verifiedByUserId" INTEGER,
    "verifiedByName" TEXT,
    "verifiedAt" TIMESTAMP(3),
    "verificationStatus" TEXT NOT NULL DEFAULT 'PENDING_VERIFICATION',
    "recordSource" TEXT NOT NULL DEFAULT 'QB_SUITE_INTERNAL',
    "notes" TEXT,
    "rejectionReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "meta_manual_payment_records_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "meta_billing_connections_customerId_status_idx" ON "meta_billing_connections"("customerId", "status");
CREATE UNIQUE INDEX "meta_billing_connections_customerId_businessId_key" ON "meta_billing_connections"("customerId", "businessId");

-- CreateIndex
CREATE INDEX "meta_billing_waba_accounts_connectionId_idx" ON "meta_billing_waba_accounts"("connectionId");
CREATE INDEX "meta_billing_waba_accounts_customerId_businessId_idx" ON "meta_billing_waba_accounts"("customerId", "businessId");
CREATE UNIQUE INDEX "meta_billing_waba_accounts_customerId_wabaId_key" ON "meta_billing_waba_accounts"("customerId", "wabaId");

-- CreateIndex
CREATE INDEX "meta_billing_ad_accounts_connectionId_idx" ON "meta_billing_ad_accounts"("connectionId");
CREATE INDEX "meta_billing_ad_accounts_customerId_businessId_idx" ON "meta_billing_ad_accounts"("customerId", "businessId");
CREATE UNIQUE INDEX "meta_billing_ad_accounts_customerId_adAccountId_key" ON "meta_billing_ad_accounts"("customerId", "adAccountId");

-- CreateIndex
CREATE INDEX "meta_manual_payment_records_customerId_verificationStatus_idx" ON "meta_manual_payment_records"("customerId", "verificationStatus");
CREATE INDEX "meta_manual_payment_records_customerId_targetAccountId_idx" ON "meta_manual_payment_records"("customerId", "targetAccountId");
CREATE UNIQUE INDEX "meta_manual_payment_records_customerId_accountType_targetAccountId_metaTransactionRef_key" ON "meta_manual_payment_records"("customerId", "accountType", "targetAccountId", "metaTransactionRef");

-- AddForeignKey
ALTER TABLE "meta_billing_waba_accounts" ADD CONSTRAINT "meta_billing_waba_accounts_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "meta_billing_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meta_billing_ad_accounts" ADD CONSTRAINT "meta_billing_ad_accounts_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "meta_billing_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meta_manual_payment_records" ADD CONSTRAINT "meta_manual_payment_records_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "meta_billing_connections"("id") ON DELETE SET NULL ON UPDATE CASCADE;
