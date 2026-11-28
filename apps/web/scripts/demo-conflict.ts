/**
 * 핵심 충돌(F11) 화면 확인용 데모 데이터 (pnpm --filter @swan/web demo:conflict)
 *
 * 데모 사용자의 데이터를 지우고, 시간이 모자라 "중요도·시험일·회차·활동이 같은 핵심 블록 둘 중 하나만" 넣을 수 있는
 * 상황을 만든 뒤 재계획합니다 → 스케줄 화면에 두 안 비교·선택 패널(#102)이 뜹니다.
 *  - 과목 2개(금융공학·선형대수): 시험일·중요도 같음
 *  - 핵심 학습 블록 4개(각 50분), 가용시간은 내일 저녁 2시간뿐 (모두 넣기엔 모자람)
 * 저장소 계층(@swan/db)만 거치므로 zod + validatePlanData 검증을 통과해야 들어갑니다.
 * 구현 가정: 데모 확인용 데이터 — 충돌 여부는 스케줄러가 정합니다. 안 뜨면 가용시간(WINDOWS)을 조정하세요.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Task } from "@swan/contracts";
import { createPrismaClient, createRepository, DEMO_USER_ID, DEMO_USER_NAME } from "@swan/db";

const rootEnv = fileURLToPath(new URL("../../../.env", import.meta.url));
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

const DAY = 86_400_000;
const KST = 9 * 3600_000;
const kstDate = (n: number) => new Date(Date.now() + KST + n * DAY).toISOString().slice(0, 10);
const at = (day: number, hm: string) => `${kstDate(day)}T${hm}:00+09:00`;

/** 가용시간: [며칠 뒤, 시작, 끝] */
const WINDOWS: [number, string, string][] = [
  [1, "19:00", "21:00"],
];

const db = createPrismaClient();
const repo = createRepository(db);

async function main() {
  await repo.ensureUser(DEMO_USER_ID, DEMO_USER_NAME);
  await repo.resetUserData(DEMO_USER_ID);

  const exam = kstDate(3);
  const fe = await repo.createCourse(DEMO_USER_ID, { name: "금융공학", exam_date: exam, priority_level: "NORMAL" });
  const la = await repo.createCourse(DEMO_USER_ID, { name: "선형대수", exam_date: exam, priority_level: "NORMAL" });

  const chapters = [
    { chapter_id: "cf-ch-fe", course_id: fe.course_id, name: "Ch.5 옵션" },
    { chapter_id: "cf-ch-la", course_id: la.course_id, name: "Ch.6 직교성" },
  ];
  const units = [
    ["cf-u-exotic", "cf-ch-fe", "이색옵션"],
    ["cf-u-barrier", "cf-ch-fe", "배리어 옵션"],
    ["cf-u-gram", "cf-ch-la", "그람-슈미트"],
    ["cf-u-ls", "cf-ch-la", "최소제곱"],
  ].map(([unit_id, chapter_id, name], i) => ({ unit_id: unit_id!, chapter_id: chapter_id!, name: name!, display_order: i + 1 }));

  const specs: { id: string; course: string; activity: Task["activity"]; unit: string; anchor?: string; minutes: number; text: string }[] = [
    { id: "cf-t-exotic", course: fe.course_id, activity: "LEARN", unit: "cf-u-exotic", minutes: 50, text: "이색옵션 정독" },
    { id: "cf-t-barrier", course: fe.course_id, activity: "LEARN", unit: "cf-u-barrier", minutes: 50, text: "배리어 옵션 예제" },
    { id: "cf-t-gram", course: la.course_id, activity: "LEARN", unit: "cf-u-gram", minutes: 50, text: "그람-슈미트 과정" },
    { id: "cf-t-ls", course: la.course_id, activity: "LEARN", unit: "cf-u-ls", minutes: 50, text: "최소제곱 해 구하기" },
  ];
  const tasks: Task[] = specs.map((s) => ({
    task_id: s.id,
    series_id: `${s.id}-series`,
    course_id: s.course,
    activity: s.activity,
    round_no: 1,
    tier: "CORE",
    required_unit_ids: [],
    review_anchor_task_id: s.anchor ?? null,
    remaining_percent: 100,
    resume_note: null,
    items: [{ item_id: `${s.id}-i0`, task_id: s.id, scope_ref: { kind: "UNIT" as const, id: s.unit }, order: 0 }],
  }));
  await repo.savePlanAdditions(DEMO_USER_ID, {
    chapters,
    units,
    problemSets: [],
    questions: [],
    tasks,
    taskMeta: specs.map((s) => ({ task_id: s.id, estimated_minutes: s.minutes, instruction_text: s.text })),
  });
  await repo.replaceAvailability(DEMO_USER_ID, WINDOWS.map(([d, s, e]) => ({ start: at(d, s), end: at(d, e) })));
  console.log(`핵심 충돌 데모 데이터 완료: 시험 ${exam} · 블록 ${tasks.length} · 가용 ${WINDOWS.length}구간. 스케줄 화면에서 "다시 맞추기"를 누르세요.`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
