-- CreateTable
CREATE TABLE "weekly_availability_slot" (
    "slot_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "weekday" INTEGER NOT NULL,
    "start_minute" INTEGER NOT NULL,
    "end_minute" INTEGER NOT NULL,

    CONSTRAINT "weekly_availability_slot_pkey" PRIMARY KEY ("slot_id")
);

-- CreateIndex
CREATE INDEX "weekly_availability_slot_user_id_idx" ON "weekly_availability_slot"("user_id");

-- AddForeignKey
ALTER TABLE "weekly_availability_slot" ADD CONSTRAINT "weekly_availability_slot_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "app_user"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;


-- 수동 작성: 요일 0~6(0=일요일), 자정부터 분 0~1440, 시작 < 종료 (자정을 넘는 구간은 API가 나눠 받음)
ALTER TABLE "weekly_availability_slot" ADD CONSTRAINT "weekly_availability_slot_range"
  CHECK ("weekday" BETWEEN 0 AND 6 AND "start_minute" >= 0 AND "end_minute" <= 1440 AND "start_minute" < "end_minute");
