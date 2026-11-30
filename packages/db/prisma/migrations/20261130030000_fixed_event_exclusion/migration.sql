-- CreateTable
CREATE TABLE "fixed_event_exclusion" (
    "exclusion_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "ref_key" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "start_at" TIMESTAMPTZ(3) NOT NULL,
    "end_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "fixed_event_exclusion_pkey" PRIMARY KEY ("exclusion_id")
);

-- CreateIndex
CREATE INDEX "fixed_event_exclusion_user_id_start_at_idx" ON "fixed_event_exclusion"("user_id", "start_at");

-- CreateIndex
CREATE UNIQUE INDEX "fixed_event_exclusion_user_id_kind_ref_key_key" ON "fixed_event_exclusion"("user_id", "kind", "ref_key");

-- AddForeignKey
ALTER TABLE "fixed_event_exclusion" ADD CONSTRAINT "fixed_event_exclusion_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "app_user"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 구현 가정(#212): 종류는 둘, 시작 < 종료
ALTER TABLE "fixed_event_exclusion" ADD CONSTRAINT "fixed_event_exclusion_kind" CHECK ("kind" IN ('CLASS', 'CALENDAR'));
ALTER TABLE "fixed_event_exclusion" ADD CONSTRAINT "fixed_event_exclusion_order" CHECK ("start_at" < "end_at");
