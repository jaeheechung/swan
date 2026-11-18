-- Prisma 스키마로 표현할 수 없는 범위 제약 (수동 작성)
-- 블록 잔여율 0~100 (U4)
ALTER TABLE "task" ADD CONSTRAINT "task_remaining_percent_range"
  CHECK ("remaining_percent" >= 0 AND "remaining_percent" <= 100);
ALTER TABLE "task" ADD CONSTRAINT "task_round_no_positive" CHECK ("round_no" >= 1);

-- 이번 수행률은 0~100 정수 (1%p 단위). 갱신 전·후 잔여율도 0~100
ALTER TABLE "progress_record" ADD CONSTRAINT "progress_record_percent_range"
  CHECK ("progress_percent" >= 0 AND "progress_percent" <= 100);
ALTER TABLE "progress_record" ADD CONSTRAINT "progress_record_remaining_range"
  CHECK ("remaining_before" >= 0 AND "remaining_before" <= 100
     AND "remaining_after" >= 0 AND "remaining_after" <= "remaining_before");

-- 시간 구간은 시작 < 종료
ALTER TABLE "availability_window" ADD CONSTRAINT "availability_window_order" CHECK ("start_at" < "end_at");
ALTER TABLE "schedule_block" ADD CONSTRAINT "schedule_block_order" CHECK ("start_at" < "end_at");

ALTER TABLE "task_plan_meta" ADD CONSTRAINT "task_plan_meta_minutes_positive" CHECK ("estimated_minutes" > 0);
