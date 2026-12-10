-- CreateTable
CREATE TABLE IF NOT EXISTS "dev_chat_notification_preferences" (
    "id" SERIAL NOT NULL,
    "employeeId" INTEGER NOT NULL,
    "directMessages" BOOLEAN NOT NULL DEFAULT true,
    "projectGroups" BOOLEAN NOT NULL DEFAULT true,
    "mentions" BOOLEAN NOT NULL DEFAULT true,
    "attachments" BOOLEAN NOT NULL DEFAULT true,
    "soundEnabled" BOOLEAN NOT NULL DEFAULT true,
    "showMessagePreview" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dev_chat_notification_preferences_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "dev_chat_notification_preferences_employeeId_key" ON "dev_chat_notification_preferences"("employeeId");

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'dev_chat_notification_preferences_employeeId_fkey'
  ) THEN
    ALTER TABLE "dev_chat_notification_preferences"
      ADD CONSTRAINT "dev_chat_notification_preferences_employeeId_fkey"
      FOREIGN KEY ("employeeId") REFERENCES "Employee"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
