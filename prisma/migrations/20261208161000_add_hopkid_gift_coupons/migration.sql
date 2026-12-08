-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "HopKidCouponType" AS ENUM ('SHOPPING_GIFT', 'CASH_REWARD_ELIGIBLE');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "HopKidActivityType" AS ENUM ('AUDITION', 'CLOTHING_SHOOT', 'INFLUENCER', 'CAMPAIGN', 'OTHER');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "HopKidDeliveryMethod" AS ENUM ('PHYSICAL', 'WHATSAPP', 'EMAIL', 'OTHER');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "HopKidCouponStatus" AS ENUM (
    'DRAFT',
    'GENERATED',
    'ASSIGNED',
    'SENT',
    'AVAILABLE',
    'REDEMPTION_REQUESTED',
    'SHOPPING_REDEEMED',
    'CASH_REWARD_REQUESTED',
    'CASH_REWARD_APPROVED',
    'CASH_REWARD_PAID',
    'EXPIRED',
    'CANCELLED'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "HopKidRewardChoice" AS ENUM ('SHOPPING', 'CASH');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "HopKidSyncDirection" AS ENUM ('QUICKBOOM_TO_HOPKID', 'HOPKID_TO_QUICKBOOM');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "HopKidSyncStatus" AS ENUM ('PENDING', 'PROCESSED', 'FAILED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateTable
CREATE TABLE IF NOT EXISTS "hopkid_gift_coupons" (
    "id" SERIAL NOT NULL,
    "publicId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "redemptionTokenHash" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "couponValue" DOUBLE PRECISION NOT NULL DEFAULT 1000,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "couponType" "HopKidCouponType" NOT NULL DEFAULT 'CASH_REWARD_ELIGIBLE',
    "status" "HopKidCouponStatus" NOT NULL DEFAULT 'GENERATED',
    "rewardChoice" "HopKidRewardChoice",
    "recipientName" TEXT,
    "childName" TEXT,
    "guardianName" TEXT,
    "guardianMobile" TEXT,
    "guardianEmail" TEXT,
    "guardianConsentRecorded" BOOLEAN NOT NULL DEFAULT false,
    "guardianConsentAt" TIMESTAMP(3),
    "piiRetentionUntil" TIMESTAMP(3),
    "activityType" "HopKidActivityType" NOT NULL DEFAULT 'AUDITION',
    "activityName" TEXT,
    "campaignReference" TEXT,
    "issueDate" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiryDate" TIMESTAMP(3) NOT NULL,
    "issuedById" INTEGER,
    "approvedById" INTEGER,
    "assignedEmployeeId" INTEGER,
    "assignedAt" TIMESTAMP(3),
    "deliveryMethod" "HopKidDeliveryMethod",
    "sentAt" TIMESTAMP(3),
    "notes" TEXT,
    "hopkidRedemptionRef" TEXT,
    "hopkidOrderId" TEXT,
    "shoppingDiscountApplied" DOUBLE PRECISION,
    "shoppingRedeemedAt" TIMESTAMP(3),
    "orderReversedAt" TIMESTAMP(3),
    "cashRequestedAt" TIMESTAMP(3),
    "cashApprovedById" INTEGER,
    "cashApprovedAt" TIMESTAMP(3),
    "cashPayoutAmount" DOUBLE PRECISION,
    "cashPaymentRef" TEXT,
    "cashTransactionId" TEXT,
    "cashPaidAt" TIMESTAMP(3),
    "cashProcessedById" INTEGER,
    "version" INTEGER NOT NULL DEFAULT 1,
    "customerId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "hopkid_gift_coupons_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "hopkid_coupon_audit_logs" (
    "id" SERIAL NOT NULL,
    "couponId" INTEGER NOT NULL,
    "previousStatus" "HopKidCouponStatus",
    "newStatus" "HopKidCouponStatus" NOT NULL,
    "changedById" INTEGER,
    "changedByLabel" TEXT NOT NULL,
    "actionSource" TEXT NOT NULL,
    "referenceId" TEXT,
    "notes" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hopkid_coupon_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "hopkid_coupon_sync_events" (
    "id" SERIAL NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "couponId" INTEGER NOT NULL,
    "couponPublicId" TEXT NOT NULL,
    "direction" "HopKidSyncDirection" NOT NULL,
    "eventType" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "HopKidSyncStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "nextRetryAt" TIMESTAMP(3),
    "processedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "hopkid_coupon_sync_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "hopkid_coupon_record_mirrors" (
    "id" SERIAL NOT NULL,
    "couponId" INTEGER NOT NULL,
    "couponPublicId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "assignedRecipient" TEXT,
    "couponValue" DOUBLE PRECISION NOT NULL,
    "validFrom" TIMESTAMP(3) NOT NULL,
    "validUntil" TIMESTAMP(3) NOT NULL,
    "redemptionType" "HopKidRewardChoice",
    "redemptionTimestamp" TIMESTAMP(3),
    "redeemedOrderId" TEXT,
    "actualDiscount" DOUBLE PRECISION,
    "cashPayoutDetails" JSONB,
    "verificationStatus" TEXT NOT NULL DEFAULT 'ACTIVE',
    "lastSyncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "hopkid_coupon_record_mirrors_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "hopkid_gift_coupons_publicId_key" ON "hopkid_gift_coupons"("publicId");
CREATE UNIQUE INDEX IF NOT EXISTS "hopkid_gift_coupons_code_key" ON "hopkid_gift_coupons"("code");
CREATE UNIQUE INDEX IF NOT EXISTS "hopkid_gift_coupons_redemptionTokenHash_key" ON "hopkid_gift_coupons"("redemptionTokenHash");
CREATE UNIQUE INDEX IF NOT EXISTS "hopkid_gift_coupons_hopkidRedemptionRef_key" ON "hopkid_gift_coupons"("hopkidRedemptionRef");
CREATE UNIQUE INDEX IF NOT EXISTS "hopkid_gift_coupons_hopkidOrderId_key" ON "hopkid_gift_coupons"("hopkidOrderId");
CREATE INDEX IF NOT EXISTS "hopkid_gift_coupons_status_idx" ON "hopkid_gift_coupons"("status");
CREATE INDEX IF NOT EXISTS "hopkid_gift_coupons_activityType_idx" ON "hopkid_gift_coupons"("activityType");
CREATE INDEX IF NOT EXISTS "hopkid_gift_coupons_guardianMobile_idx" ON "hopkid_gift_coupons"("guardianMobile");
CREATE INDEX IF NOT EXISTS "hopkid_gift_coupons_assignedEmployeeId_idx" ON "hopkid_gift_coupons"("assignedEmployeeId");
CREATE INDEX IF NOT EXISTS "hopkid_gift_coupons_issuedById_idx" ON "hopkid_gift_coupons"("issuedById");
CREATE INDEX IF NOT EXISTS "hopkid_gift_coupons_issueDate_idx" ON "hopkid_gift_coupons"("issueDate");
CREATE INDEX IF NOT EXISTS "hopkid_gift_coupons_expiryDate_idx" ON "hopkid_gift_coupons"("expiryDate");
CREATE INDEX IF NOT EXISTS "hopkid_gift_coupons_customerId_idx" ON "hopkid_gift_coupons"("customerId");
CREATE INDEX IF NOT EXISTS "hopkid_gift_coupons_deletedAt_idx" ON "hopkid_gift_coupons"("deletedAt");

CREATE INDEX IF NOT EXISTS "hopkid_coupon_audit_logs_couponId_createdAt_idx" ON "hopkid_coupon_audit_logs"("couponId", "createdAt");
CREATE INDEX IF NOT EXISTS "hopkid_coupon_audit_logs_actionSource_idx" ON "hopkid_coupon_audit_logs"("actionSource");

CREATE UNIQUE INDEX IF NOT EXISTS "hopkid_coupon_sync_events_idempotencyKey_key" ON "hopkid_coupon_sync_events"("idempotencyKey");
CREATE INDEX IF NOT EXISTS "hopkid_coupon_sync_events_couponId_createdAt_idx" ON "hopkid_coupon_sync_events"("couponId", "createdAt");
CREATE INDEX IF NOT EXISTS "hopkid_coupon_sync_events_status_nextRetryAt_idx" ON "hopkid_coupon_sync_events"("status", "nextRetryAt");

CREATE UNIQUE INDEX IF NOT EXISTS "hopkid_coupon_record_mirrors_couponId_key" ON "hopkid_coupon_record_mirrors"("couponId");
CREATE UNIQUE INDEX IF NOT EXISTS "hopkid_coupon_record_mirrors_couponPublicId_key" ON "hopkid_coupon_record_mirrors"("couponPublicId");
CREATE UNIQUE INDEX IF NOT EXISTS "hopkid_coupon_record_mirrors_code_key" ON "hopkid_coupon_record_mirrors"("code");
CREATE INDEX IF NOT EXISTS "hopkid_coupon_record_mirrors_code_idx" ON "hopkid_coupon_record_mirrors"("code");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "hopkid_gift_coupons" ADD CONSTRAINT "hopkid_gift_coupons_issuedById_fkey" FOREIGN KEY ("issuedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "hopkid_gift_coupons" ADD CONSTRAINT "hopkid_gift_coupons_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "hopkid_gift_coupons" ADD CONSTRAINT "hopkid_gift_coupons_assignedEmployeeId_fkey" FOREIGN KEY ("assignedEmployeeId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "hopkid_gift_coupons" ADD CONSTRAINT "hopkid_gift_coupons_cashApprovedById_fkey" FOREIGN KEY ("cashApprovedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "hopkid_gift_coupons" ADD CONSTRAINT "hopkid_gift_coupons_cashProcessedById_fkey" FOREIGN KEY ("cashProcessedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "hopkid_coupon_audit_logs" ADD CONSTRAINT "hopkid_coupon_audit_logs_couponId_fkey" FOREIGN KEY ("couponId") REFERENCES "hopkid_gift_coupons"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "hopkid_coupon_audit_logs" ADD CONSTRAINT "hopkid_coupon_audit_logs_changedById_fkey" FOREIGN KEY ("changedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "hopkid_coupon_sync_events" ADD CONSTRAINT "hopkid_coupon_sync_events_couponId_fkey" FOREIGN KEY ("couponId") REFERENCES "hopkid_gift_coupons"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "hopkid_coupon_record_mirrors" ADD CONSTRAINT "hopkid_coupon_record_mirrors_couponId_fkey" FOREIGN KEY ("couponId") REFERENCES "hopkid_gift_coupons"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
