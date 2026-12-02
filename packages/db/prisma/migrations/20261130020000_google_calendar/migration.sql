-- AlterTable
ALTER TABLE "calendar_busy_interval" ADD COLUMN     "event_key" TEXT,
ADD COLUMN     "title" TEXT;

-- CreateTable
CREATE TABLE "google_calendar_connection" (
    "user_id" TEXT NOT NULL,
    "email" TEXT,
    "refresh_token" TEXT NOT NULL,
    "access_token" TEXT,
    "access_expires_at" TIMESTAMPTZ(3),
    "connected_at" TIMESTAMPTZ(3) NOT NULL,
    "last_synced_at" TIMESTAMPTZ(3),

    CONSTRAINT "google_calendar_connection_pkey" PRIMARY KEY ("user_id")
);

-- AddForeignKey
ALTER TABLE "google_calendar_connection" ADD CONSTRAINT "google_calendar_connection_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "app_user"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;
