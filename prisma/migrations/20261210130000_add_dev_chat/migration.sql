-- CreateEnum
CREATE TYPE "DevChatConversationType" AS ENUM ('DIRECT', 'PROJECT_GROUP');

-- CreateEnum
CREATE TYPE "DevChatMessageType" AS ENUM ('TEXT', 'IMAGE', 'VIDEO', 'AUDIO', 'PDF', 'DOCUMENT', 'ARCHIVE', 'CODE', 'PROJECT_REF', 'TASK_REF', 'ISSUE_REF', 'SYSTEM');

-- CreateTable
CREATE TABLE "dev_chat_conversations" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "type" "DevChatConversationType" NOT NULL,
    "projectId" INTEGER,
    "directPairKey" TEXT,
    "title" TEXT,
    "description" TEXT,
    "imageUrl" TEXT,
    "visibility" TEXT NOT NULL DEFAULT 'PROJECT_MEMBERS',
    "createdById" INTEGER NOT NULL,
    "lastMessageAt" TIMESTAMP(3),
    "lastMessageText" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "dev_chat_conversations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dev_chat_conversation_members" (
    "id" SERIAL NOT NULL,
    "conversationId" INTEGER NOT NULL,
    "employeeId" INTEGER NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'MEMBER',
    "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leftAt" TIMESTAMP(3),
    "lastReadAt" TIMESTAMP(3),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "membershipStatus" TEXT NOT NULL DEFAULT 'ACTIVE',
    "mutedNotifications" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "dev_chat_conversation_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dev_chat_messages" (
    "id" SERIAL NOT NULL,
    "conversationId" INTEGER NOT NULL,
    "senderId" INTEGER NOT NULL,
    "clientMessageId" TEXT,
    "messageType" "DevChatMessageType" NOT NULL DEFAULT 'TEXT',
    "content" TEXT,
    "replyToMessageId" INTEGER,
    "referenceType" TEXT,
    "referenceId" INTEGER,
    "referenceMeta" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "editedAt" TIMESTAMP(3),
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "dev_chat_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dev_chat_attachments" (
    "id" SERIAL NOT NULL,
    "messageId" INTEGER NOT NULL,
    "uploadedById" INTEGER,
    "fileName" TEXT NOT NULL,
    "originalFileName" TEXT,
    "storedFileName" TEXT,
    "fileType" TEXT NOT NULL,
    "fileExtension" TEXT,
    "fileSize" INTEGER NOT NULL,
    "storageKey" TEXT NOT NULL,
    "attachmentType" TEXT NOT NULL DEFAULT 'DOCUMENT',
    "uploadStatus" TEXT NOT NULL DEFAULT 'COMPLETED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "dev_chat_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dev_chat_message_reactions" (
    "id" SERIAL NOT NULL,
    "messageId" INTEGER NOT NULL,
    "employeeId" INTEGER NOT NULL,
    "reaction" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dev_chat_message_reactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dev_chat_message_receipts" (
    "id" SERIAL NOT NULL,
    "messageId" INTEGER NOT NULL,
    "employeeId" INTEGER NOT NULL,
    "deliveredAt" TIMESTAMP(3),
    "readAt" TIMESTAMP(3),

    CONSTRAINT "dev_chat_message_receipts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dev_chat_membership_logs" (
    "id" SERIAL NOT NULL,
    "conversationId" INTEGER NOT NULL,
    "employeeId" INTEGER NOT NULL,
    "actorEmployeeId" INTEGER,
    "action" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dev_chat_membership_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "dev_chat_conversations_customerId_directPairKey_key" ON "dev_chat_conversations"("customerId", "directPairKey");

-- CreateIndex
CREATE UNIQUE INDEX "dev_chat_conversations_customerId_projectId_key" ON "dev_chat_conversations"("customerId", "projectId");

-- CreateIndex
CREATE INDEX "dev_chat_conversations_customerId_type_lastMessageAt_idx" ON "dev_chat_conversations"("customerId", "type", "lastMessageAt");

-- CreateIndex
CREATE UNIQUE INDEX "dev_chat_conversation_members_conversationId_employeeId_key" ON "dev_chat_conversation_members"("conversationId", "employeeId");

-- CreateIndex
CREATE INDEX "dev_chat_conversation_members_employeeId_isActive_idx" ON "dev_chat_conversation_members"("employeeId", "isActive");

-- CreateIndex
CREATE UNIQUE INDEX "dev_chat_messages_conversationId_senderId_clientMessageId_key" ON "dev_chat_messages"("conversationId", "senderId", "clientMessageId");

-- CreateIndex
CREATE INDEX "dev_chat_messages_conversationId_createdAt_idx" ON "dev_chat_messages"("conversationId", "createdAt");

-- CreateIndex
CREATE INDEX "dev_chat_attachments_messageId_idx" ON "dev_chat_attachments"("messageId");

-- CreateIndex
CREATE UNIQUE INDEX "dev_chat_message_reactions_messageId_employeeId_reaction_key" ON "dev_chat_message_reactions"("messageId", "employeeId", "reaction");

-- CreateIndex
CREATE UNIQUE INDEX "dev_chat_message_receipts_messageId_employeeId_key" ON "dev_chat_message_receipts"("messageId", "employeeId");

-- CreateIndex
CREATE INDEX "dev_chat_message_receipts_employeeId_readAt_idx" ON "dev_chat_message_receipts"("employeeId", "readAt");

-- CreateIndex
CREATE INDEX "dev_chat_membership_logs_conversationId_createdAt_idx" ON "dev_chat_membership_logs"("conversationId", "createdAt");

-- CreateIndex
CREATE INDEX "dev_chat_membership_logs_employeeId_createdAt_idx" ON "dev_chat_membership_logs"("employeeId", "createdAt");

-- AddForeignKey
ALTER TABLE "dev_chat_conversations" ADD CONSTRAINT "dev_chat_conversations_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "hrm_projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dev_chat_conversations" ADD CONSTRAINT "dev_chat_conversations_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dev_chat_conversation_members" ADD CONSTRAINT "dev_chat_conversation_members_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "dev_chat_conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dev_chat_conversation_members" ADD CONSTRAINT "dev_chat_conversation_members_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dev_chat_messages" ADD CONSTRAINT "dev_chat_messages_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "dev_chat_conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dev_chat_messages" ADD CONSTRAINT "dev_chat_messages_senderId_fkey" FOREIGN KEY ("senderId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dev_chat_messages" ADD CONSTRAINT "dev_chat_messages_replyToMessageId_fkey" FOREIGN KEY ("replyToMessageId") REFERENCES "dev_chat_messages"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dev_chat_attachments" ADD CONSTRAINT "dev_chat_attachments_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "dev_chat_messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dev_chat_message_reactions" ADD CONSTRAINT "dev_chat_message_reactions_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "dev_chat_messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dev_chat_message_reactions" ADD CONSTRAINT "dev_chat_message_reactions_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dev_chat_message_receipts" ADD CONSTRAINT "dev_chat_message_receipts_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "dev_chat_messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dev_chat_message_receipts" ADD CONSTRAINT "dev_chat_message_receipts_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dev_chat_membership_logs" ADD CONSTRAINT "dev_chat_membership_logs_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "dev_chat_conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
