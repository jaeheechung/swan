-- AlterTable: 과목별 시험 종료 시각 (#146, DB 전용 · 선택 입력)
ALTER TABLE "course" ADD COLUMN "exam_end_at" TIMESTAMPTZ(3);
