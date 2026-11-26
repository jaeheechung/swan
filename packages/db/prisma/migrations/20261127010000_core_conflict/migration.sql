-- CreateTable
CREATE TABLE "core_conflict" (
    "owner_id" TEXT NOT NULL,
    "conflict_id" TEXT NOT NULL,
    "task_ids" TEXT[],
    "options" JSONB NOT NULL,
    "chosen_task_id" TEXT,
    "computed_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "core_conflict_pkey" PRIMARY KEY ("owner_id")
);

-- CreateTable
CREATE TABLE "core_conflict_choice" (
    "owner_id" TEXT NOT NULL,
    "task_a_id" TEXT NOT NULL,
    "task_b_id" TEXT NOT NULL,
    "kept_task_id" TEXT NOT NULL,
    "chosen_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "core_conflict_choice_pkey" PRIMARY KEY ("owner_id","task_a_id","task_b_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "core_conflict_conflict_id_key" ON "core_conflict"("conflict_id");

-- AddForeignKey
ALTER TABLE "core_conflict" ADD CONSTRAINT "core_conflict_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "app_user"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "core_conflict_choice" ADD CONSTRAINT "core_conflict_choice_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "app_user"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;


-- 수동 작성: 충돌은 서로 다른 두 과업, 선택은 정렬한 쌍 중 하나를 남김
ALTER TABLE "core_conflict" ADD CONSTRAINT "core_conflict_two_tasks"
  CHECK (cardinality("task_ids") = 2 AND "task_ids"[1] <> "task_ids"[2]);
ALTER TABLE "core_conflict" ADD CONSTRAINT "core_conflict_chosen_in_pair"
  CHECK ("chosen_task_id" IS NULL OR "chosen_task_id" = ANY ("task_ids"));
ALTER TABLE "core_conflict_choice" ADD CONSTRAINT "core_conflict_choice_pair_order" CHECK ("task_a_id" < "task_b_id" COLLATE "C");
ALTER TABLE "core_conflict_choice" ADD CONSTRAINT "core_conflict_choice_kept_in_pair"
  CHECK ("kept_task_id" IN ("task_a_id", "task_b_id"));
