-- CreateTable
CREATE TABLE "manual_unavailable" (
    "unavailable_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "start_at" TIMESTAMPTZ(3) NOT NULL,
    "end_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "manual_unavailable_pkey" PRIMARY KEY ("unavailable_id")
);

-- CreateIndex
CREATE INDEX "manual_unavailable_user_id_start_at_idx" ON "manual_unavailable"("user_id", "start_at");

-- AddForeignKey
ALTER TABLE "manual_unavailable" ADD CONSTRAINT "manual_unavailable_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "app_user"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 구현 가정(#145): 시작 < 종료 (schedule_block_order와 같은 규칙)
ALTER TABLE "manual_unavailable" ADD CONSTRAINT "manual_unavailable_order" CHECK ("start_at" < "end_at");
