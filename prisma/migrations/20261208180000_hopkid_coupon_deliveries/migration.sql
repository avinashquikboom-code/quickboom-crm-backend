CREATE TABLE "hopkid_coupon_deliveries" (
    "id" SERIAL NOT NULL,
    "couponId" INTEGER NOT NULL,
    "channel" TEXT NOT NULL,
    "recipient" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "providerMessageId" TEXT,
    "error" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "hopkid_coupon_deliveries_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "hopkid_coupon_deliveries_couponId_channel_key" ON "hopkid_coupon_deliveries"("couponId", "channel");
CREATE INDEX "hopkid_coupon_deliveries_providerMessageId_idx" ON "hopkid_coupon_deliveries"("providerMessageId");

ALTER TABLE "hopkid_coupon_deliveries" ADD CONSTRAINT "hopkid_coupon_deliveries_couponId_fkey" FOREIGN KEY ("couponId") REFERENCES "hopkid_gift_coupons"("id") ON DELETE CASCADE ON UPDATE CASCADE;
