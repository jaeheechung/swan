-- AlterTable: 과목별 시험 종료 시각 (#146, DB 전용 · 선택 입력)
-- 구현 가정: main에 먼저 들어간 20261130030000_fixed_event_exclusion 뒤로 순서를 옮기며 이름을 바꿈
--   (옛 이름 20261130000000_course_exam_end). 옛 이름으로 이미 적용한 DB에서도 다시 돌 수 있게 IF NOT EXISTS
ALTER TABLE "course" ADD COLUMN IF NOT EXISTS "exam_end_at" TIMESTAMPTZ(3);
