-- CreateTable
CREATE TABLE "class_slot" (
    "slot_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "place" TEXT,
    "professor" TEXT,
    "weekday" INTEGER NOT NULL,
    "start_minute" INTEGER NOT NULL,
    "end_minute" INTEGER NOT NULL,

    CONSTRAINT "class_slot_pkey" PRIMARY KEY ("slot_id")
);

-- CreateTable
CREATE TABLE "timetable_source" (
    "user_id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "label" TEXT,
    "imported_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "timetable_source_pkey" PRIMARY KEY ("user_id")
);

-- CreateIndex
CREATE INDEX "class_slot_user_id_idx" ON "class_slot"("user_id");

-- AddForeignKey
ALTER TABLE "class_slot" ADD CONSTRAINT "class_slot_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "app_user"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "timetable_source" ADD CONSTRAINT "timetable_source_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "app_user"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 구현 가정(#209): 요일 0~6, 하루 안의 구간 (weekly_availability_slot과 같은 규칙)
ALTER TABLE "class_slot" ADD CONSTRAINT "class_slot_range" CHECK ("weekday" BETWEEN 0 AND 6 AND "start_minute" >= 0 AND "start_minute" < "end_minute" AND "end_minute" <= 1440);
