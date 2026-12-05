-- Plan-generated Work identity key (see Work.generationKey in schema.prisma).
ALTER TABLE "Work" ADD COLUMN IF NOT EXISTS "generationKey" TEXT;

-- Backfill existing plan-generated rows only. They are recognised by the workflow steps that
-- WorkService.generatePlanSchedules always attaches; manual and rework items stay NULL.
UPDATE "Work" w
SET "generationKey" = lower(btrim(w."title"))
WHERE w."generationKey" IS NULL
  AND w."subscriptionId" IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM "WorkTask" t
    WHERE t."workId" = w."id" AND t."title" = '1. Asset & Content Preparation'
  );
