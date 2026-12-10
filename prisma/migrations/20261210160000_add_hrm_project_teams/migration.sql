-- Add sourceTeamId to hrm_project_assignments
ALTER TABLE "hrm_project_assignments"
ADD COLUMN IF NOT EXISTS "sourceTeamId" INTEGER;

CREATE INDEX IF NOT EXISTS "hrm_project_assignments_sourceTeamId_idx"
ON "hrm_project_assignments"("sourceTeamId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'hrm_project_assignments_sourceTeamId_fkey'
  ) THEN
    ALTER TABLE "hrm_project_assignments"
    ADD CONSTRAINT "hrm_project_assignments_sourceTeamId_fkey"
    FOREIGN KEY ("sourceTeamId") REFERENCES "Team"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- CreateTable hrm_project_teams
CREATE TABLE IF NOT EXISTS "hrm_project_teams" (
    "id" SERIAL NOT NULL,
    "customerId" INTEGER NOT NULL,
    "projectId" INTEGER NOT NULL,
    "teamId" INTEGER NOT NULL,
    "assignedById" INTEGER,
    "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removedAt" TIMESTAMP(3),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "hrm_project_teams_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "hrm_project_teams_projectId_teamId_key"
ON "hrm_project_teams"("projectId", "teamId");

CREATE INDEX IF NOT EXISTS "hrm_project_teams_customerId_teamId_isActive_idx"
ON "hrm_project_teams"("customerId", "teamId", "isActive");

CREATE INDEX IF NOT EXISTS "hrm_project_teams_projectId_isActive_idx"
ON "hrm_project_teams"("projectId", "isActive");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'hrm_project_teams_projectId_fkey'
  ) THEN
    ALTER TABLE "hrm_project_teams"
    ADD CONSTRAINT "hrm_project_teams_projectId_fkey"
    FOREIGN KEY ("projectId") REFERENCES "hrm_projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'hrm_project_teams_teamId_fkey'
  ) THEN
    ALTER TABLE "hrm_project_teams"
    ADD CONSTRAINT "hrm_project_teams_teamId_fkey"
    FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
