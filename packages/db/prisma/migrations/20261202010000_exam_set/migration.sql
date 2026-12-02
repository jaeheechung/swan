-- CreateTable
CREATE TABLE "exam_set" (
    "problem_set_id" TEXT NOT NULL,
    "estimated_minutes" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "exam_set_pkey" PRIMARY KEY ("problem_set_id")
);

-- AddForeignKey
ALTER TABLE "exam_set" ADD CONSTRAINT "exam_set_problem_set_id_fkey" FOREIGN KEY ("problem_set_id") REFERENCES "problem_set"("problem_set_id") ON DELETE CASCADE ON UPDATE CASCADE;

