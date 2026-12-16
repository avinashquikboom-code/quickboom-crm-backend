-- Partial-payment lifecycle policy. Defaults keep today's behaviour (activate / schedule only when fully paid).
ALTER TABLE "general_settings" ADD COLUMN IF NOT EXISTS "partialPaymentActivationPolicy" TEXT NOT NULL DEFAULT 'FULL_PAYMENT';
ALTER TABLE "general_settings" ADD COLUMN IF NOT EXISTS "partialPaymentCalendarPolicy" TEXT NOT NULL DEFAULT 'FULL_PAYMENT';
ALTER TABLE "Plan" ADD COLUMN IF NOT EXISTS "partialPaymentActivationPolicy" TEXT;
ALTER TABLE "Plan" ADD COLUMN IF NOT EXISTS "partialPaymentCalendarPolicy" TEXT;
