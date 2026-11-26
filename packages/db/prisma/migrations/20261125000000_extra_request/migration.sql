-- CreateEnum
CREATE TYPE "ExtraRequestStatus" AS ENUM ('PENDING', 'COMPLETED', 'FAILED');

-- CreateTable
CREATE TABLE "extra_request" (
    "owner_id" TEXT NOT NULL,
    "request_id" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "course_id" TEXT,
    "status" "ExtraRequestStatus" NOT NULL DEFAULT 'PENDING',
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "task_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "error_code" TEXT,
    "claimed_at" TIMESTAMPTZ(3) NOT NULL,
    "completed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "extra_request_pkey" PRIMARY KEY ("owner_id","request_id")
);

-- AddForeignKey
ALTER TABLE "extra_request" ADD CONSTRAINT "extra_request_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "app_user"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;


-- 수동 작성: 시도 번호는 1 이상, 완료 상태와 완료 시각은 함께
ALTER TABLE "extra_request" ADD CONSTRAINT "extra_request_attempt_positive" CHECK ("attempt" >= 1);
ALTER TABLE "extra_request" ADD CONSTRAINT "extra_request_completed_at"
  CHECK (("status" = 'COMPLETED') = ("completed_at" IS NOT NULL));
