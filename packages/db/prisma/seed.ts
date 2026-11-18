/**
 * 개발용 예시 데이터 (pnpm db:seed)
 *
 * 데모 사용자의 기존 데이터를 지우고 금융공학·선형대수 예시 과목·단원·문항·태스크 블록과
 * 앞으로 7일의 가용시간(19:00~22:00 KST)을 넣습니다. 시각별 배정은 넣지 않습니다
 * — S02에서 "재계획"을 누르면 스케줄러가 만듭니다.
 * 저장소 계층을 거치므로 시드 데이터도 zod + validatePlanData 검증을 통과해야 들어갑니다.
 */
import { createPrismaClient, createRepository, DEMO_USER_ID, DEMO_USER_NAME } from "../src/index";
import type { Task } from "@swan/contracts";

const dayMs = 24 * 60 * 60 * 1000;
const kstDate = (offsetDays: number) => new Date(Date.now() + 9 * 3600_000 + offsetDays * dayMs).toISOString().slice(0, 10);

const db = createPrismaClient();
const repo = createRepository(db);

async function main() {
  await repo.ensureUser(DEMO_USER_ID, DEMO_USER_NAME);
  await repo.resetUserData(DEMO_USER_ID);

  const fe = await repo.createCourse(DEMO_USER_ID, { name: "금융공학", exam_date: kstDate(14), priority_level: "HIGH" });
  const la = await repo.createCourse(DEMO_USER_ID, { name: "선형대수", exam_date: kstDate(18) });

  const task = (t: Omit<Task, "review_anchor_task_id" | "remaining_percent" | "resume_note"> & Partial<Task>): Task => ({
    review_anchor_task_id: null,
    remaining_percent: 100,
    resume_note: null,
    ...t,
  });

  await repo.savePlanAdditions(DEMO_USER_ID, {
    chapters: [
      { chapter_id: "seed-ch-fe3", course_id: fe.course_id, name: "Ch.3 파생상품" },
      { chapter_id: "seed-ch-fe4", course_id: fe.course_id, name: "Ch.4 위험관리" },
      { chapter_id: "seed-ch-la1", course_id: la.course_id, name: "Ch.1 행렬과 연립방정식" },
    ],
    units: [
      { unit_id: "seed-u-binomial", chapter_id: "seed-ch-fe3", name: "바이노미얼 모델", display_order: 1 },
      { unit_id: "seed-u-bs", chapter_id: "seed-ch-fe3", name: "블랙-숄즈 모형", display_order: 2 },
      { unit_id: "seed-u-var", chapter_id: "seed-ch-fe4", name: "VaR", display_order: 3 },
      { unit_id: "seed-u-gauss", chapter_id: "seed-ch-la1", name: "가우스 소거법", display_order: 1 },
    ],
    problemSets: [{ problem_set_id: "seed-ps-2025", course_id: fe.course_id, label: "2025년 기출", question_range_raw: "3-5" }],
    questions: ["3", "4", "5"].map((n) => ({
      question_id: `seed-q-2025-${n}`,
      problem_set_id: "seed-ps-2025",
      label: n,
      unit_ids: n === "5" ? ["seed-u-binomial", "seed-u-bs"] : ["seed-u-binomial"],
    })),
    tasks: [
      task({ task_id: "seed-t-learn-binomial", series_id: "seed-s-learn-binomial", course_id: fe.course_id, activity: "LEARN", round_no: 1, tier: "CORE", required_unit_ids: [],
        items: [{ item_id: "seed-i-1", task_id: "seed-t-learn-binomial", scope_ref: { kind: "UNIT", id: "seed-u-binomial" }, order: 0 }] }),
      task({ task_id: "seed-t-learn-bs", series_id: "seed-s-learn-bs", course_id: fe.course_id, activity: "LEARN", round_no: 1, tier: "CORE", required_unit_ids: [],
        items: [{ item_id: "seed-i-2", task_id: "seed-t-learn-bs", scope_ref: { kind: "UNIT", id: "seed-u-bs" }, order: 0 }] }),
      task({ task_id: "seed-t-recall-2025", series_id: "seed-s-recall-2025", course_id: fe.course_id, activity: "RECALL", round_no: 1, tier: "CORE",
        required_unit_ids: ["seed-u-binomial", "seed-u-bs"],
        items: ["3", "4", "5"].map((n, order) => ({ item_id: `seed-i-q${n}`, task_id: "seed-t-recall-2025", scope_ref: { kind: "QUESTION" as const, id: `seed-q-2025-${n}` }, order })) }),
      task({ task_id: "seed-t-learn-var", series_id: "seed-s-learn-var", course_id: fe.course_id, activity: "LEARN", round_no: 1, tier: "EXTRA", required_unit_ids: [],
        items: [{ item_id: "seed-i-3", task_id: "seed-t-learn-var", scope_ref: { kind: "UNIT", id: "seed-u-var" }, order: 0 }] }),
      task({ task_id: "seed-t-learn-gauss", series_id: "seed-s-learn-gauss", course_id: la.course_id, activity: "LEARN", round_no: 1, tier: "CORE", required_unit_ids: [],
        items: [{ item_id: "seed-i-4", task_id: "seed-t-learn-gauss", scope_ref: { kind: "UNIT", id: "seed-u-gauss" }, order: 0 }] }),
    ],
    taskMeta: [
      { task_id: "seed-t-learn-binomial", estimated_minutes: 60, instruction_text: "교안 Ch.3 바이노미얼 모델 정독, 1기간·2기간 예제 손으로 풀기" },
      { task_id: "seed-t-learn-bs", estimated_minutes: 90, instruction_text: "교안 Ch.3 블랙-숄즈 유도와 가정 정리" },
      { task_id: "seed-t-recall-2025", estimated_minutes: 60, instruction_text: "2025년 기출 3–5번 풀이" },
      { task_id: "seed-t-learn-var", estimated_minutes: 45, instruction_text: "교안 Ch.4 VaR 정의와 계산 예제" },
      { task_id: "seed-t-learn-gauss", estimated_minutes: 60, instruction_text: "교재 1장 가우스 소거법 예제 1–6" },
    ],
  });

  // 앞으로 7일, 매일 19:00~22:00 KST
  const windows = Array.from({ length: 7 }, (_, i) => {
    const d = kstDate(i);
    return { start: `${d}T19:00:00+09:00`, end: `${d}T22:00:00+09:00` };
  });
  await repo.replaceAvailability(DEMO_USER_ID, windows);

  const plan = await repo.loadPlanData(DEMO_USER_ID);
  console.log(`시드 완료: 과목 ${plan.courses.length} · 단원 ${plan.units.length} · 문항 ${plan.questions.length} · 블록 ${plan.tasks.length} · 가용시간 ${windows.length}일`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
