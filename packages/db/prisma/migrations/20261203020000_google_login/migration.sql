-- DropForeignKey
ALTER TABLE "user_credential" DROP CONSTRAINT "user_credential_user_id_fkey";

-- DropTable
DROP TABLE "user_credential";

-- CreateTable
CREATE TABLE "google_account" (
    "user_id" TEXT NOT NULL,
    "google_sub" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "google_account_pkey" PRIMARY KEY ("user_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "google_account_google_sub_key" ON "google_account"("google_sub");

-- CreateIndex
CREATE INDEX "google_account_email_idx" ON "google_account"("email");

-- AddForeignKey
ALTER TABLE "google_account" ADD CONSTRAINT "google_account_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "app_user"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

