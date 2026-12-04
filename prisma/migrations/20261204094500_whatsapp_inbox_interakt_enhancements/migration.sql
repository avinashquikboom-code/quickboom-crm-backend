ALTER TYPE "WhatsAppConversationStatus" ADD VALUE IF NOT EXISTS 'RESOLVED';
ALTER TYPE "WhatsAppConversationStatus" ADD VALUE IF NOT EXISTS 'ARCHIVED';

ALTER TABLE "whatsapp_conversations"
  ADD COLUMN IF NOT EXISTS "wabaId" TEXT,
  ADD COLUMN IF NOT EXISTS "waUserId" TEXT,
  ADD COLUMN IF NOT EXISTS "optInStatus" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "tags" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS "isArchived" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "resolvedAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "whatsapp_conversations_customerId_phoneNumberId_phone_idx"
  ON "whatsapp_conversations"("customerId", "phoneNumberId", "phone");

CREATE TABLE IF NOT EXISTS "whatsapp_conversation_notes" (
  "id" SERIAL NOT NULL,
  "customerId" INTEGER NOT NULL,
  "conversationId" INTEGER NOT NULL,
  "authorUserId" INTEGER,
  "authorName" TEXT,
  "content" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "whatsapp_conversation_notes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "whatsapp_conversation_notes_conversationId_fkey"
    FOREIGN KEY ("conversationId") REFERENCES "whatsapp_conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "whatsapp_conversation_notes_conversationId_createdAt_idx"
  ON "whatsapp_conversation_notes"("conversationId", "createdAt");
CREATE INDEX IF NOT EXISTS "whatsapp_conversation_notes_customerId_conversationId_idx"
  ON "whatsapp_conversation_notes"("customerId", "conversationId");
