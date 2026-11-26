-- CreateTable
CREATE TABLE "calendar_busy_interval" (
    "busy_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "start_at" TIMESTAMPTZ(3) NOT NULL,
    "end_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "calendar_busy_interval_pkey" PRIMARY KEY ("busy_id")
);

-- CreateIndex
CREATE INDEX "calendar_busy_interval_user_id_start_at_idx" ON "calendar_busy_interval"("user_id", "start_at");

-- AddForeignKey
ALTER TABLE "calendar_busy_interval" ADD CONSTRAINT "calendar_busy_interval_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "app_user"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;


-- 수동 작성: 가용시간과 같은 순서 검사
ALTER TABLE "calendar_busy_interval" ADD CONSTRAINT "calendar_busy_interval_order" CHECK ("start_at" < "end_at");
