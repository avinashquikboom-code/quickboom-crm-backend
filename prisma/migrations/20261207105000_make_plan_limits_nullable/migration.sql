-- AlterTable: make Plan quota/limit fields optional (nullable) without altering existing rows
ALTER TABLE "Plan"
  ALTER COLUMN "userLimit" DROP NOT NULL,
  ALTER COLUMN "leadLimit" DROP NOT NULL,
  ALTER COLUMN "storageLimit" DROP NOT NULL;
