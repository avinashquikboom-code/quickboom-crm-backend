ALTER TABLE "Contact"
  ADD COLUMN IF NOT EXISTS "countryCode" TEXT DEFAULT '+91',
  ADD COLUMN IF NOT EXISTS "normalizedPhone" TEXT,
  ADD COLUMN IF NOT EXISTS "companyName" TEXT,
  ADD COLUMN IF NOT EXISTS "whatsappOptIn" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "linkedLeadId" INTEGER,
  ADD COLUMN IF NOT EXISTS "linkedCustomerId" INTEGER;

CREATE INDEX IF NOT EXISTS "Contact_customerId_normalizedPhone_idx"
  ON "Contact"("customerId", "normalizedPhone");

ALTER TABLE "whatsapp_conversations"
  ADD COLUMN IF NOT EXISTS "linkedContactId" INTEGER;

DO $$ BEGIN
  ALTER TABLE "whatsapp_conversations"
    ADD CONSTRAINT "whatsapp_conversations_linkedContactId_fkey"
    FOREIGN KEY ("linkedContactId") REFERENCES "Contact"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;
