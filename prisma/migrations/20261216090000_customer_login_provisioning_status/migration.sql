-- Track portal-login provisioning (default temporary password) for WON-lead customers.
ALTER TABLE "customers"
  ADD COLUMN "loginProvisioningStatus" TEXT,
  ADD COLUMN "loginProvisioningError" TEXT,
  ADD COLUMN "loginProvisioningAttempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "loginProvisionedAt" TIMESTAMP(3),
  ADD COLUMN "loginProvisioningUpdatedAt" TIMESTAMP(3);

CREATE INDEX "customers_loginProvisioningStatus_idx" ON "customers"("loginProvisioningStatus");
