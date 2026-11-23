-- 하루 정리(#88): 수행률 기록 ↔ 시각별 배정 연결(block_id), 이 기록을 만든 하루 정리 요청 ID(review_request_id)
-- DDL은 prisma migrate diff(이전 schema.prisma → 새 schema.prisma)로 생성, 백필 UPDATE는 수동 작성

-- AlterTable
ALTER TABLE "progress_record" ADD COLUMN     "block_id" TEXT,
ADD COLUMN     "review_request_id" TEXT;

-- CreateIndex
CREATE INDEX "progress_record_block_id_idx" ON "progress_record"("block_id");

-- CreateIndex
CREATE INDEX "progress_record_review_request_id_idx" ON "progress_record"("review_request_id");

-- AddForeignKey
ALTER TABLE "progress_record" ADD CONSTRAINT "progress_record_block_id_fkey" FOREIGN KEY ("block_id") REFERENCES "schedule_block"("block_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 백필 (수동 작성): 세션에 배정이 있던 기존 수행률 기록은 그 배정에 대한 응답.
-- 세션의 사실만 옮기고, 세션·배정이 없는 기록은 추측해 연결하지 않음 (null 유지)
UPDATE "progress_record" AS pr
SET "block_id" = es."block_id"
FROM "execution_session" AS es
WHERE pr."session_id" = es."session_id"
  AND es."block_id" IS NOT NULL
  AND pr."block_id" IS NULL;
