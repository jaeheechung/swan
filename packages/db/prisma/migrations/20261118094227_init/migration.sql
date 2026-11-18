-- CreateEnum
CREATE TYPE "PriorityLevel" AS ENUM ('LOW', 'NORMAL', 'HIGH');

-- CreateEnum
CREATE TYPE "Activity" AS ENUM ('LEARN', 'RECALL', 'REVIEW');

-- CreateEnum
CREATE TYPE "Tier" AS ENUM ('CORE', 'EXTRA');

-- CreateEnum
CREATE TYPE "ScopeKind" AS ENUM ('UNIT', 'QUESTION');

-- CreateEnum
CREATE TYPE "ExternalSourceKind" AS ENUM ('SYLLABUS', 'PSEUDO_SYLLABUS', 'RECALL_PROBLEM_LIST');

-- CreateEnum
CREATE TYPE "HoldReason" AS ENUM ('NO_CAPACITY', 'PREREQUISITE');

-- CreateEnum
CREATE TYPE "SessionStatus" AS ENUM ('RUNNING', 'PAUSED', 'ENDED');

-- CreateEnum
CREATE TYPE "TimerEventType" AS ENUM ('START', 'PAUSE', 'RESUME', 'END');

-- CreateTable
CREATE TABLE "app_user" (
    "user_id" TEXT NOT NULL,
    "display_name" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "app_user_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "course" (
    "course_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "exam_date" DATE NOT NULL,
    "priority_level" "PriorityLevel" NOT NULL DEFAULT 'NORMAL',
    "owner_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "course_pkey" PRIMARY KEY ("course_id")
);

-- CreateTable
CREATE TABLE "chapter" (
    "chapter_id" TEXT NOT NULL,
    "course_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chapter_pkey" PRIMARY KEY ("chapter_id")
);

-- CreateTable
CREATE TABLE "study_unit" (
    "unit_id" TEXT NOT NULL,
    "chapter_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "display_order" INTEGER NOT NULL,

    CONSTRAINT "study_unit_pkey" PRIMARY KEY ("unit_id")
);

-- CreateTable
CREATE TABLE "problem_set" (
    "problem_set_id" TEXT NOT NULL,
    "course_id" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "question_range_raw" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "problem_set_pkey" PRIMARY KEY ("problem_set_id")
);

-- CreateTable
CREATE TABLE "question_item" (
    "question_id" TEXT NOT NULL,
    "problem_set_id" TEXT NOT NULL,
    "label" TEXT NOT NULL,

    CONSTRAINT "question_item_pkey" PRIMARY KEY ("question_id")
);

-- CreateTable
CREATE TABLE "question_item_unit" (
    "question_id" TEXT NOT NULL,
    "unit_id" TEXT NOT NULL,
    "position" INTEGER NOT NULL,

    CONSTRAINT "question_item_unit_pkey" PRIMARY KEY ("question_id","unit_id")
);

-- CreateTable
CREATE TABLE "task" (
    "task_id" TEXT NOT NULL,
    "series_id" TEXT NOT NULL,
    "course_id" TEXT NOT NULL,
    "activity" "Activity" NOT NULL,
    "round_no" INTEGER NOT NULL,
    "tier" "Tier" NOT NULL,
    "review_anchor_task_id" TEXT,
    "remaining_percent" DECIMAL(7,4) NOT NULL DEFAULT 100,
    "resume_note" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "task_pkey" PRIMARY KEY ("task_id")
);

-- CreateTable
CREATE TABLE "task_required_unit" (
    "task_id" TEXT NOT NULL,
    "unit_id" TEXT NOT NULL,
    "position" INTEGER NOT NULL,

    CONSTRAINT "task_required_unit_pkey" PRIMARY KEY ("task_id","unit_id")
);

-- CreateTable
CREATE TABLE "task_item" (
    "item_id" TEXT NOT NULL,
    "task_id" TEXT NOT NULL,
    "scope_kind" "ScopeKind" NOT NULL,
    "scope_id" TEXT NOT NULL,
    "order" INTEGER NOT NULL,

    CONSTRAINT "task_item_pkey" PRIMARY KEY ("item_id")
);

-- CreateTable
CREATE TABLE "external_source" (
    "source_id" TEXT NOT NULL,
    "course_id" TEXT NOT NULL,
    "kind" "ExternalSourceKind" NOT NULL,
    "raw_text" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "external_source_pkey" PRIMARY KEY ("source_id")
);

-- CreateTable
CREATE TABLE "task_plan_meta" (
    "task_id" TEXT NOT NULL,
    "estimated_minutes" INTEGER NOT NULL,
    "instruction_text" TEXT NOT NULL,
    "rationale" TEXT,

    CONSTRAINT "task_plan_meta_pkey" PRIMARY KEY ("task_id")
);

-- CreateTable
CREATE TABLE "availability_window" (
    "window_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "start_at" TIMESTAMPTZ(3) NOT NULL,
    "end_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "availability_window_pkey" PRIMARY KEY ("window_id")
);

-- CreateTable
CREATE TABLE "schedule_block" (
    "block_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "task_id" TEXT NOT NULL,
    "start_at" TIMESTAMPTZ(3) NOT NULL,
    "end_at" TIMESTAMPTZ(3) NOT NULL,
    "split_index" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "schedule_block_pkey" PRIMARY KEY ("block_id")
);

-- CreateTable
CREATE TABLE "hold_candidate" (
    "task_id" TEXT NOT NULL,
    "reason" "HoldReason" NOT NULL,
    "computed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hold_candidate_pkey" PRIMARY KEY ("task_id")
);

-- CreateTable
CREATE TABLE "execution_session" (
    "session_id" TEXT NOT NULL,
    "task_id" TEXT NOT NULL,
    "block_id" TEXT,
    "status" "SessionStatus" NOT NULL,
    "started_at" TIMESTAMPTZ(3) NOT NULL,
    "ended_at" TIMESTAMPTZ(3),
    "active_seconds" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "execution_session_pkey" PRIMARY KEY ("session_id")
);

-- CreateTable
CREATE TABLE "timer_event" (
    "event_id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "type" "TimerEventType" NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "timer_event_pkey" PRIMARY KEY ("event_id")
);

-- CreateTable
CREATE TABLE "progress_record" (
    "record_id" TEXT NOT NULL,
    "request_id" TEXT NOT NULL,
    "task_id" TEXT NOT NULL,
    "session_id" TEXT,
    "progress_percent" INTEGER NOT NULL,
    "remaining_before" DECIMAL(7,4) NOT NULL,
    "remaining_after" DECIMAL(7,4) NOT NULL,
    "note" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "progress_record_pkey" PRIMARY KEY ("record_id")
);

-- CreateIndex
CREATE INDEX "course_owner_id_idx" ON "course"("owner_id");

-- CreateIndex
CREATE INDEX "chapter_course_id_idx" ON "chapter"("course_id");

-- CreateIndex
CREATE INDEX "study_unit_chapter_id_idx" ON "study_unit"("chapter_id");

-- CreateIndex
CREATE INDEX "problem_set_course_id_idx" ON "problem_set"("course_id");

-- CreateIndex
CREATE UNIQUE INDEX "question_item_problem_set_id_label_key" ON "question_item"("problem_set_id", "label");

-- CreateIndex
CREATE INDEX "task_course_id_idx" ON "task"("course_id");

-- CreateIndex
CREATE UNIQUE INDEX "task_series_id_round_no_key" ON "task"("series_id", "round_no");

-- CreateIndex
CREATE INDEX "task_item_task_id_idx" ON "task_item"("task_id");

-- CreateIndex
CREATE INDEX "external_source_course_id_idx" ON "external_source"("course_id");

-- CreateIndex
CREATE INDEX "availability_window_user_id_start_at_idx" ON "availability_window"("user_id", "start_at");

-- CreateIndex
CREATE INDEX "schedule_block_user_id_start_at_idx" ON "schedule_block"("user_id", "start_at");

-- CreateIndex
CREATE INDEX "execution_session_task_id_idx" ON "execution_session"("task_id");

-- CreateIndex
CREATE INDEX "timer_event_session_id_at_idx" ON "timer_event"("session_id", "at");

-- CreateIndex
CREATE UNIQUE INDEX "progress_record_request_id_key" ON "progress_record"("request_id");

-- CreateIndex
CREATE UNIQUE INDEX "progress_record_session_id_key" ON "progress_record"("session_id");

-- CreateIndex
CREATE INDEX "progress_record_task_id_created_at_idx" ON "progress_record"("task_id", "created_at");

-- AddForeignKey
ALTER TABLE "course" ADD CONSTRAINT "course_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "app_user"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chapter" ADD CONSTRAINT "chapter_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "course"("course_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "study_unit" ADD CONSTRAINT "study_unit_chapter_id_fkey" FOREIGN KEY ("chapter_id") REFERENCES "chapter"("chapter_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "problem_set" ADD CONSTRAINT "problem_set_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "course"("course_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "question_item" ADD CONSTRAINT "question_item_problem_set_id_fkey" FOREIGN KEY ("problem_set_id") REFERENCES "problem_set"("problem_set_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "question_item_unit" ADD CONSTRAINT "question_item_unit_question_id_fkey" FOREIGN KEY ("question_id") REFERENCES "question_item"("question_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "question_item_unit" ADD CONSTRAINT "question_item_unit_unit_id_fkey" FOREIGN KEY ("unit_id") REFERENCES "study_unit"("unit_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task" ADD CONSTRAINT "task_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "course"("course_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task" ADD CONSTRAINT "task_review_anchor_task_id_fkey" FOREIGN KEY ("review_anchor_task_id") REFERENCES "task"("task_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_required_unit" ADD CONSTRAINT "task_required_unit_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "task"("task_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_required_unit" ADD CONSTRAINT "task_required_unit_unit_id_fkey" FOREIGN KEY ("unit_id") REFERENCES "study_unit"("unit_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_item" ADD CONSTRAINT "task_item_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "task"("task_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "external_source" ADD CONSTRAINT "external_source_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "course"("course_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_plan_meta" ADD CONSTRAINT "task_plan_meta_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "task"("task_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "availability_window" ADD CONSTRAINT "availability_window_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "app_user"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "schedule_block" ADD CONSTRAINT "schedule_block_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "app_user"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "schedule_block" ADD CONSTRAINT "schedule_block_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "task"("task_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hold_candidate" ADD CONSTRAINT "hold_candidate_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "task"("task_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "execution_session" ADD CONSTRAINT "execution_session_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "task"("task_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "execution_session" ADD CONSTRAINT "execution_session_block_id_fkey" FOREIGN KEY ("block_id") REFERENCES "schedule_block"("block_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "timer_event" ADD CONSTRAINT "timer_event_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "execution_session"("session_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "progress_record" ADD CONSTRAINT "progress_record_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "task"("task_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "progress_record" ADD CONSTRAINT "progress_record_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "execution_session"("session_id") ON DELETE SET NULL ON UPDATE CASCADE;
