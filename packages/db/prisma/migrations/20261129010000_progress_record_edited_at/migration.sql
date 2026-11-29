-- 수행 기록 정정 (구현 가정, 명세 §11 "기존 응답 정정"): 사용자가 수행률·메모를 고친 시각. 고친 적 없으면 NULL
ALTER TABLE "progress_record" ADD COLUMN "edited_at" TIMESTAMPTZ(3);
