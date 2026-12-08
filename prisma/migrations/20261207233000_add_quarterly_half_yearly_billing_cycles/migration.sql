-- Safe additive migration: extend SubscriptionBillingCycle and add optional quarterly/half-yearly Plan prices
ALTER TYPE "SubscriptionBillingCycle" ADD VALUE IF NOT EXISTS 'QUARTERLY';
ALTER TYPE "SubscriptionBillingCycle" ADD VALUE IF NOT EXISTS 'HALF_YEARLY';

ALTER TABLE "Plan"
  ADD COLUMN IF NOT EXISTS "quarterlyPrice" DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS "halfYearlyPrice" DOUBLE PRECISION;
