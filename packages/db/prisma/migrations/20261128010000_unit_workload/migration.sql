-- CreateTable
CREATE TABLE "unit_workload" (
    "unit_id" TEXT NOT NULL,
    "weeks" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "unit_workload_pkey" PRIMARY KEY ("unit_id")
);

-- AddForeignKey
ALTER TABLE "unit_workload" ADD CONSTRAINT "unit_workload_unit_id_fkey" FOREIGN KEY ("unit_id") REFERENCES "study_unit"("unit_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 구현 가정(#191): 에이전트 UnitWorkload와 같은 범위 (0 < weeks <= 52)
ALTER TABLE "unit_workload" ADD CONSTRAINT "unit_workload_weeks_range" CHECK ("weeks" > 0 AND "weeks" <= 52);
