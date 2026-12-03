DO $$ BEGIN
  CREATE TYPE "WhatsAppConversationStatus" AS ENUM ('OPEN', 'CLOSED');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  CREATE TYPE "WhatsAppMessageDirection" AS ENUM ('INBOUND', 'OUTBOUND');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  CREATE TYPE "WhatsAppMessageDeliveryStatus" AS ENUM ('SENDING', 'SENT', 'DELIVERED', 'READ', 'FAILED');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

CREATE TABLE IF NOT EXISTS "whatsapp_conversations" (
  "id" SERIAL NOT NULL,
  "customerId" INTEGER NOT NULL,
  "phoneNumberId" TEXT,
  "phone" TEXT NOT NULL,
  "profileName" TEXT,
  "status" "WhatsAppConversationStatus" NOT NULL DEFAULT 'OPEN',
  "unreadCount" INTEGER NOT NULL DEFAULT 0,
  "lastMessageAt" TIMESTAMP(3),
  "lastMessagePreview" TEXT,
  "lastCustomerMessageAt" TIMESTAMP(3),
  "assignedEmployeeId" INTEGER,
  "linkedCustomerId" INTEGER,
  "linkedLeadId" INTEGER,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "whatsapp_conversations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "whatsapp_conversations_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "whatsapp_conversations_assignedEmployeeId_fkey" FOREIGN KEY ("assignedEmployeeId") REFERENCES "Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "whatsapp_conversations_linkedCustomerId_fkey" FOREIGN KEY ("linkedCustomerId") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "whatsapp_conversations_linkedLeadId_fkey" FOREIGN KEY ("linkedLeadId") REFERENCES "Lead"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_conversations_customerId_phone_key"
  ON "whatsapp_conversations"("customerId", "phone");
CREATE INDEX IF NOT EXISTS "whatsapp_conversations_customerId_status_lastMessageAt_idx"
  ON "whatsapp_conversations"("customerId", "status", "lastMessageAt");
CREATE INDEX IF NOT EXISTS "whatsapp_conversations_customerId_assignedEmployeeId_idx"
  ON "whatsapp_conversations"("customerId", "assignedEmployeeId");
CREATE INDEX IF NOT EXISTS "whatsapp_conversations_customerId_unreadCount_idx"
  ON "whatsapp_conversations"("customerId", "unreadCount");
CREATE INDEX IF NOT EXISTS "whatsapp_conversations_phone_idx"
  ON "whatsapp_conversations"("phone");

CREATE TABLE IF NOT EXISTS "whatsapp_messages" (
  "id" SERIAL NOT NULL,
  "customerId" INTEGER NOT NULL,
  "conversationId" INTEGER NOT NULL,
  "waMessageId" TEXT,
  "direction" "WhatsAppMessageDirection" NOT NULL,
  "type" TEXT NOT NULL DEFAULT 'text',
  "body" TEXT,
  "templateName" TEXT,
  "templateLanguage" TEXT,
  "mediaUrl" TEXT,
  "mediaMimeType" TEXT,
  "fileName" TEXT,
  "status" "WhatsAppMessageDeliveryStatus" NOT NULL DEFAULT 'SENT',
  "errorCode" TEXT,
  "errorMessage" TEXT,
  "sentByUserId" INTEGER,
  "sentByName" TEXT,
  "sentAt" TIMESTAMP(3),
  "deliveredAt" TIMESTAMP(3),
  "readAt" TIMESTAMP(3),
  "rawPayload" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "whatsapp_messages_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "whatsapp_messages_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "whatsapp_messages_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "whatsapp_conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_messages_waMessageId_key"
  ON "whatsapp_messages"("waMessageId");
CREATE INDEX IF NOT EXISTS "whatsapp_messages_conversationId_createdAt_idx"
  ON "whatsapp_messages"("conversationId", "createdAt");
CREATE INDEX IF NOT EXISTS "whatsapp_messages_customerId_createdAt_idx"
  ON "whatsapp_messages"("customerId", "createdAt");
CREATE INDEX IF NOT EXISTS "whatsapp_messages_waMessageId_idx"
  ON "whatsapp_messages"("waMessageId");
