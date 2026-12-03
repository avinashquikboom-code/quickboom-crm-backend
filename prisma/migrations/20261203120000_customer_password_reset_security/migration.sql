ALTER TABLE "User"
  ADD COLUMN "customerPasswordResetOtpHash" TEXT,
  ADD COLUMN "customerPasswordResetOtpExpiresAt" TIMESTAMP(3),
  ADD COLUMN "customerPasswordResetOtpAttempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "customerPasswordResetOtpLastSentAt" TIMESTAMP(3),
  ADD COLUMN "customerPasswordResetAuthHash" TEXT,
  ADD COLUMN "customerPasswordResetAuthExpiresAt" TIMESTAMP(3);

CREATE INDEX "User_customerPasswordResetOtpExpiresAt_idx"
  ON "User"("customerPasswordResetOtpExpiresAt");

CREATE INDEX "User_customerPasswordResetAuthExpiresAt_idx"
  ON "User"("customerPasswordResetAuthExpiresAt");
