/**
 * 화면 확인용 데모 데이터 (pnpm --filter @swan/web demo:data)
 *
 * 기존 시드(pnpm db:seed)는 블록 5개·지난 기록 없음이라 화면을 확인하기 어렵습니다.
 * 이 스크립트는 데모 사용자의 데이터를 지우고, 화면의 모든 상태가 한 번씩 보이도록 넣습니다.
 *  - 과목 2개(금융공학·선형대수), 단원·문항·블록(학습·인출·복습)
 *  - 4일 전부터 시험까지의 가용시간(한 주 시간표 반복)
 *  - 지난 배정: 완료 / 일부 수행(메모) / 0% 확인 / 기록 안 함(하루 정리 대상)
 *  - 오늘·앞으로의 배정, 보류 후보 2개, 끝낸 타이머 세션 1개
 * 저장소 계층(@swan/db)만 거치므로 zod + validatePlanData 검증을 통과해야 들어갑니다.
 * 잔여율은 submitProgress(→ applyProgress)로만 바뀝니다. 직접 잔여율을 쓰지 않습니다.
 *
 * 구현 가정: 데모 확인용 데이터 — 실제 스케줄러 배치가 아니라 시간을 손으로 정해 넣습니다.
 * "다시 맞추기(재계획)"를 누르면 앞으로의 배정은 스케줄러가 다시 놓습니다.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Task } from "@swan/contracts";
import { createPrismaClient, createRepository, DEMO_USER_ID, DEMO_USER_NAME } from "@swan/db";

const rootEnv = fileURLToPath(new URL("../../../.env", import.meta.url));
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

const DAY = 86_400_000;
const KST = 9 * 3600_000;
/** 오늘부터 n일 뒤의 KST 날짜 YYYY-MM-DD */
const kstDate = (n: number) => new Date(Date.now() + KST + n * DAY).toISOString().slice(0, 10);
const at = (day: number, hm: string) => `${kstDate(day)}T${hm}:00+09:00`;

const db = createPrismaClient();
const repo = createRepository(db);
let reqSeq = 0;
const reqId = () => `demo-req-${Date.now()}-${reqSeq++}`;

type TaskSpec = {
  id: string;
  course: "fe" | "la";
  activity: Task["activity"];
  round?: number;
  tier?: Task["tier"];
  units?: string[];
  questions?: string[];
  requires?: string[];
  anchor?: string;
  minutes: number;
  text: string;
};

async function main() {
  await repo.ensureUser(DEMO_USER_ID, DEMO_USER_NAME);
  await repo.resetUserData(DEMO_USER_ID);

  const fe = await repo.createCourse(DEMO_USER_ID, { name: "금융공학", exam_date: kstDate(8), priority_level: "HIGH" });
  const la = await repo.createCourse(DEMO_USER_ID, { name: "선형대수", exam_date: kstDate(12), priority_level: "NORMAL" });
  const cid = { fe: fe.course_id, la: la.course_id };

  const chapters = [
    { chapter_id: "demo-ch-fe1", course_id: fe.course_id, name: "Ch.1 이항모형" },
    { chapter_id: "demo-ch-fe2", course_id: fe.course_id, name: "Ch.2 위험중립가격" },
    { chapter_id: "demo-ch-fe3", course_id: fe.course_id, name: "Ch.3 블랙-숄즈" },
    { chapter_id: "demo-ch-fe4", course_id: fe.course_id, name: "Ch.4 변동성" },
    { chapter_id: "demo-ch-la4", course_id: la.course_id, name: "Ch.4 고유값" },
    { chapter_id: "demo-ch-la5", course_id: la.course_id, name: "Ch.5 특이값 분해" },
  ];
  const units = [
    ["demo-u-binomial", "demo-ch-fe1", "바이노미얼 모델"],
    ["demo-u-tree", "demo-ch-fe1", "다기간 트리"],
    ["demo-u-replicate", "demo-ch-fe2", "복제 포트폴리오"],
    ["demo-u-bs", "demo-ch-fe3", "블랙-숄즈 유도와 가정"],
    ["demo-u-greeks", "demo-ch-fe3", "그릭스"],
    ["demo-u-delta", "demo-ch-fe3", "델타 헤지"],
    ["demo-u-iv", "demo-ch-fe4", "내재변동성"],
    ["demo-u-smile", "demo-ch-fe4", "변동성 미소"],
    ["demo-u-eigen", "demo-ch-la4", "고유값과 고유벡터"],
    ["demo-u-diag", "demo-ch-la4", "대각화"],
    ["demo-u-svd", "demo-ch-la5", "특이값 분해"],
  ].map(([unit_id, chapter_id, name], i) => ({ unit_id: unit_id!, chapter_id: chapter_id!, name: name!, display_order: i + 1 }));

  const problemSets = [
    { problem_set_id: "demo-ps-fe2025", course_id: fe.course_id, label: "2025년 기출", question_range_raw: "1-5" },
    { problem_set_id: "demo-ps-la5", course_id: la.course_id, label: "연습문제 5장", question_range_raw: "5.1-5.6" },
  ];
  const questions = [
    ...["1", "2", "3", "4", "5"].map((n) => ({
      question_id: `demo-q-fe-${n}`,
      problem_set_id: "demo-ps-fe2025",
      label: n,
      unit_ids: Number(n) <= 2 ? ["demo-u-binomial"] : ["demo-u-bs"],
    })),
    ...["5.1", "5.2", "5.3", "5.4", "5.5", "5.6"].map((n) => ({
      question_id: `demo-q-la-${n}`,
      problem_set_id: "demo-ps-la5",
      label: n,
      unit_ids: ["demo-u-eigen"],
    })),
  ];

  const specs: TaskSpec[] = [
    { id: "demo-t-binomial", course: "fe", activity: "LEARN", units: ["demo-u-binomial", "demo-u-tree"], minutes: 60, text: "바이노미얼 모델 정독, 1기간·2기간 예제" },
    { id: "demo-t-replicate", course: "fe", activity: "LEARN", units: ["demo-u-replicate"], minutes: 50, text: "복제 포트폴리오와 위험중립확률" },
    { id: "demo-t-bs", course: "fe", activity: "LEARN", units: ["demo-u-bs"], minutes: 60, text: "블랙-숄즈 유도와 가정" },
    { id: "demo-t-greeks", course: "fe", activity: "LEARN", units: ["demo-u-greeks", "demo-u-delta"], minutes: 50, text: "그릭스와 델타 헤지 개념" },
    { id: "demo-t-iv", course: "fe", activity: "LEARN", units: ["demo-u-iv"], minutes: 40, text: "내재변동성 정리" },
    { id: "demo-t-fe-recall12", course: "fe", activity: "RECALL", questions: ["demo-q-fe-1", "demo-q-fe-2"], requires: ["demo-u-binomial"], minutes: 30, text: "2025 기출 1–2번" },
    { id: "demo-t-fe-recall345", course: "fe", activity: "RECALL", questions: ["demo-q-fe-3", "demo-q-fe-4", "demo-q-fe-5"], requires: ["demo-u-bs"], minutes: 60, text: "2025 기출 3–5번" },
    { id: "demo-t-fe-review1", course: "fe", activity: "REVIEW", round: 1, units: ["demo-u-binomial", "demo-u-tree"], anchor: "demo-t-binomial", minutes: 40, text: "이항모형 정리" },
    { id: "demo-t-fe-review2", course: "fe", activity: "REVIEW", round: 2, units: ["demo-u-replicate"], anchor: "demo-t-replicate", minutes: 30, text: "위험중립가격 다시 보기" },
    { id: "demo-t-smile", course: "fe", activity: "LEARN", round: 2, tier: "EXTRA", units: ["demo-u-smile"], minutes: 50, text: "변동성 미소 심화" },
    { id: "demo-t-eigen", course: "la", activity: "LEARN", units: ["demo-u-eigen"], minutes: 50, text: "고유값과 고유벡터" },
    { id: "demo-t-diag", course: "la", activity: "LEARN", units: ["demo-u-diag"], minutes: 50, text: "대각화" },
    { id: "demo-t-svd", course: "la", activity: "LEARN", units: ["demo-u-svd"], minutes: 30, text: "SVD 다시 보기" },
    { id: "demo-t-la-recall", course: "la", activity: "RECALL", questions: ["demo-q-la-5.1", "demo-q-la-5.2", "demo-q-la-5.3", "demo-q-la-5.4", "demo-q-la-5.5", "demo-q-la-5.6"], requires: ["demo-u-eigen"], minutes: 60, text: "연습문제 5.1–5.6" },
    { id: "demo-t-la-review", course: "la", activity: "REVIEW", round: 1, units: ["demo-u-diag"], anchor: "demo-t-diag", minutes: 50, text: "대각화 정리" },
    { id: "demo-t-la-apply", course: "la", activity: "REVIEW", round: 2, tier: "EXTRA", units: ["demo-u-svd"], anchor: "demo-t-svd", minutes: 40, text: "행렬 분해 응용" },
  ];

  const tasks: Task[] = specs.map((s) => ({
    task_id: s.id,
    series_id: `${s.id}-series`,
    course_id: cid[s.course],
    activity: s.activity,
    round_no: s.round ?? 1,
    tier: s.tier ?? "CORE",
    required_unit_ids: s.requires ?? [],
    review_anchor_task_id: s.anchor ?? null,
    remaining_percent: 100,
    resume_note: null,
    items: [
      ...(s.units ?? []).map((id, order) => ({ item_id: `${s.id}-i${order}`, task_id: s.id, scope_ref: { kind: "UNIT" as const, id }, order })),
      ...(s.questions ?? []).map((id, order) => ({ item_id: `${s.id}-q${order}`, task_id: s.id, scope_ref: { kind: "QUESTION" as const, id }, order })),
    ],
  }));

  await repo.savePlanAdditions(DEMO_USER_ID, {
    chapters,
    units,
    problemSets,
    questions,
    tasks,
    taskMeta: specs.map((s) => ({ task_id: s.id, estimated_minutes: s.minutes, instruction_text: s.text })),
  });

  // 한 주 시간표: 평일 14–17시·19–22시, 주말 10–12시·14–18시 (4일 전부터 시험 전날까지)
  const windows: { start: string; end: string }[] = [];
  for (let d = -4; d < 12; d++) {
    const wd = new Date(`${kstDate(d)}T00:00:00Z`).getUTCDay();
    const ranges = wd === 0 || wd === 6 ? [["10:00", "12:00"], ["14:00", "18:00"]] : [["14:00", "17:00"], ["19:00", "22:00"]];
    for (const [s, e] of ranges) windows.push({ start: at(d, s!), end: at(d, e!) });
  }
  await repo.replaceAvailability(DEMO_USER_ID, windows);

  // 배정: [며칠 뒤, 시작, 끝, 블록]. 지난 날은 기록으로 남고, 앞으로는 재계획하면 스케줄러가 다시 놓음
  // 블록 길이를 20~80분으로 고루 섞음 → 돌 길이(20분 = 동그라미, 10분마다 길어짐)를 화면에서 확인
  // 구현 가정: 데모 확인용. 명세의 계획 블록은 최대 60분이라 70·80분 블록은 실제 계획에선 나오지 않음
  const plan: [number, string, string, string][] = [
    [-4, "19:00", "20:20", "demo-t-binomial"], // 80
    [-4, "20:30", "21:00", "demo-t-eigen"], // 30
    [-3, "14:00", "14:20", "demo-t-fe-recall12"], // 20
    [-3, "19:00", "19:50", "demo-t-replicate"], // 50
    [-3, "20:00", "21:10", "demo-t-bs"], // 70
    [-2, "14:00", "14:40", "demo-t-diag"], // 40
    [-2, "19:00", "19:20", "demo-t-fe-review1"], // 20
    [-2, "19:30", "20:50", "demo-t-la-recall"], // 80
    [-1, "14:00", "15:00", "demo-t-bs"], // 60
    [-1, "19:00", "19:30", "demo-t-greeks"], // 30
    [-1, "19:40", "20:30", "demo-t-svd"], // 50
    [1, "14:00", "15:20", "demo-t-fe-recall345"], // 80
    [1, "19:00", "19:20", "demo-t-fe-review2"], // 20
    [1, "19:30", "20:10", "demo-t-diag"], // 40
    [2, "19:00", "20:10", "demo-t-la-recall"], // 70
    [2, "20:20", "20:50", "demo-t-iv"], // 30
    [3, "14:00", "14:50", "demo-t-la-review"], // 50
    [4, "10:00", "11:00", "demo-t-fe-review1"], // 60
    [5, "14:00", "14:30", "demo-t-svd"], // 30
  ];
  // 오늘 배정은 지금 시각 기준으로 놓음 (언제 실행해도 지난 블록 · 진행 중 블록 · 남은 블록이 보이게)
  // 구현 가정: 새벽에 실행하면 지난 블록이 어제로 넘어가지 않게 오늘 0시 뒤로 밀어 둠
  const nowMs = Date.now();
  const today: [number, number, string][] = [
    [-170, -90, "demo-t-fe-recall345"], // 80
    [-80, -50, "demo-t-eigen"], // 30
    [-30, 20, "demo-t-greeks"], // 50 · 지금
    [30, 90, "demo-t-iv"], // 60
    [100, 120, "demo-t-la-review"], // 20
    [130, 200, "demo-t-fe-review2"], // 70
  ];
  const dayStart = Math.floor((nowMs + KST) / DAY) * DAY - KST;
  let base = Math.floor(nowMs / 600_000) * 600_000;
  const earliest = base + today[0]![0] * 60_000;
  if (earliest < dayStart) base += Math.ceil((dayStart - earliest) / 600_000) * 600_000;
  const rel = (min: number) => new Date(base + min * 60_000).toISOString();
  const nowIso = new Date(nowMs).toISOString();
  const { blocks } = await repo.replaceSchedule(DEMO_USER_ID, {
    now: nowIso,
    blocks: [
      ...plan.map(([d, s, e, task_id]) => ({ task_id, start: at(d, s), end: at(d, e), split_index: 0 })),
      ...today.map(([s, e, task_id]) => ({ task_id, start: rel(s), end: rel(e), split_index: 0 })),
    ],
    // 보류 후보: 시간 안에 못 넣은 블록 (지우지 않음)
    holds: [
      { task_id: "demo-t-smile", reason: "NO_CAPACITY" },
      { task_id: "demo-t-la-apply", reason: "NO_CAPACITY" },
    ],
  });
  const blockOf = (task: string, day: number | null, start: string) => {
    const iso = day === null ? new Date(start).getTime() : new Date(at(day, start)).getTime();
    const b = blocks.find((x) => x.task_id === task && new Date(x.start).getTime() === iso);
    if (!b) throw new Error(`배정을 찾지 못했습니다: ${task} ${day} ${start}`);
    return b.block_id;
  };

  // 끝낸 타이머 세션 1개 (누적 학습 시간이 보이게): 4일 전 19:00–19:52, 중간 4분 정지
  const session = await repo.startSession(DEMO_USER_ID, { task_id: "demo-t-binomial", block_id: blockOf("demo-t-binomial", -4, "19:00"), at: at(-4, "19:00") });
  await repo.applyTimerEvent(DEMO_USER_ID, session.session_id, "PAUSE", at(-4, "19:20"));
  await repo.applyTimerEvent(DEMO_USER_ID, session.session_id, "RESUME", at(-4, "19:24"));
  await repo.applyTimerEvent(DEMO_USER_ID, session.session_id, "END", at(-4, "19:52"));

  // 지난 배정의 수행률 (잔여율은 applyProgress로만 바뀜). 일부러 기록하지 않은 배정도 남김 → 하루 정리 패널
  const records: [string, number | null, string, number, string | null, string | null][] = [
    ["demo-t-fe-recall345", null, rel(today[0]![0]), 40, "4번 마지막 계산 다시", null],
    ["demo-t-binomial", -4, "19:00", 100, null, session.session_id],
    ["demo-t-eigen", -4, "20:30", 60, "예제 4.3부터 이어서", null],
    ["demo-t-fe-recall12", -3, "14:00", 100, null, null],
    ["demo-t-replicate", -3, "19:00", 100, null, null],
    ["demo-t-bs", -3, "20:00", 47, "1기간 예제까지 완료, 2기간 트리부터", null],
    ["demo-t-diag", -2, "14:00", 0, null, null],
    ["demo-t-fe-review1", -2, "19:00", 50, "트리 그림 다시 그려 보기", null],
    // -2일 19:50 연습문제 5.1–5.6 · -1일 배정들 · 오늘 두 번째 배정은 기록하지 않음 (UNRECORDED)
  ];
  for (const [task_id, d, s, progress_percent, note, session_id] of records) {
    await repo.submitProgress(DEMO_USER_ID, {
      request_id: reqId(),
      task_id,
      session_id,
      block_id: blockOf(task_id, d, s),
      progress_percent,
      note,
    });
  }

  const loaded = await repo.loadPlanData(DEMO_USER_ID);
  console.log(
    `데모 데이터 완료: 과목 ${loaded.courses.length} · 단원 ${loaded.units.length} · 블록 ${loaded.tasks.length} · 배정 ${blocks.length} · 수행 기록 ${records.length} · 보류 2`,
  );
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
