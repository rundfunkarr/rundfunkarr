-- AlterTable
ALTER TABLE "AuthConfig" ADD COLUMN "apiKeyProtected" BOOLEAN NOT NULL DEFAULT false;
-- Keys of installations with active login were never publicly readable.
UPDATE "AuthConfig" SET "apiKeyProtected" = "enabled";

-- AlterTable
ALTER TABLE "AuthSession" ADD COLUMN "method" TEXT NOT NULL DEFAULT 'password';
ALTER TABLE "AuthSession" ADD COLUMN "idToken" TEXT;
