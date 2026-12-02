import { validatePlanData } from "@swan/contracts";
import { describe, expect, it, vi } from "vitest";
import { createInitialTaskPreviewer, type InitialTaskPreview } from "./initial-task-policy";
import { policyFixture } from "./initial-task-policy.fixture";
import { AgentInputError, AgentOutputError } from "./validated";
import type { PlanContext } from "./types";

const groupsOf = (r: InitialTaskPreview, kind: string, scopeId?: string) =>
  r.groups.filter((g) => g.kind === kind && (!scopeId || ("unit_id" in g ? g.unit_id : g.problem_set_id) === scopeId));
const tasksOf = (r: InitialTaskPreview, kind: string, scopeId?: string) => {
  const ids = new Set(groupsOf(r, kind, scopeId).map((g) => g.task_id));
  return r.plan.tasks.filter((t) => ids.has(t.task_id));
};
const scopesOf = (r: InitialTaskPreview, kind: string, scopeId?: string) =>
  tasksOf(r, kind, scopeId).flatMap((t) => t.items.map((i) => i.scope_ref.id));
const minutesOf = (r: InitialTaskPreview, kind: string, scopeId?: string) => {
  const ids = new Set(groupsOf(r, kind, scopeId).map((g) => g.task_id));
  return r.plan.meta.filter((m) => ids.has(m.task_id)).map((m) => m.estimated_minutes);
};
/** 생성 목록에서 과업 종류가 바뀌는 순서. 예: ["LEARN", "EXAM", "REVIEW"] */
const phaseSequence = (r: InitialTaskPreview, courseId?: string) => {
  const kind = new Map(r.groups.map((g) => [g.task_id, g.kind]));
  const seq: string[] = [];
  for (const t of r.plan.tasks) {
    if (courseId && t.course_id !== courseId) continue;
    const k = kind.get(t.task_id)!;
    if (seq.at(-1) !== k) seq.push(k);
  }
  return seq;
};

/** 가상 자료의 문제 자료를 기출로 지정하는 구성 의견 */
const EXAM = { exam_set_ids: ["midterm"] };

function withSecondCourse(ctx: PlanContext): PlanContext {
  ctx.courses.push({ course_id: "math", name: "선형대수", exam_date: "2026-12-12", priority_level: "NORMAL" });
  ctx.chapters.push({ chapter_id: "m-ch", course_id: "math", name: "행렬" });
  ctx.units.push(
    { unit_id: "m1", chapter_id: "m-ch", name: "행렬 연산", display_order: 1 },
    { unit_id: "m2", chapter_id: "m-ch", name: "역행렬", display_order: 2 },
  );
  return ctx;
}

describe("최초 과업 3단계 정책: 학습 → 기출문제풀이 → 복습", () => {
  it("모든 중단원 학습 뒤 기출을 풀고, 이후 중단원별 복습 1차·2차를 둔다 (기본 강도, 설계 정리 D3)", async () => {
    const ctx = policyFixture();
    const result = await createInitialTaskPreviewer().preview(ctx, { preferences: EXAM });
    expect(phaseSequence(result)).toEqual(["LEARN", "EXAM", "REVIEW"]);
    expect(scopesOf(result, "LEARN")).toEqual(["u1", "u2", "u3"]);
    expect(scopesOf(result, "EXAM")).toEqual(["q1", "q2", "q3", "q4", "q5"]);
    expect(scopesOf(result, "REVIEW")).toEqual(["u1", "u2", "u3", "u1", "u2", "u3"]);
    expect(tasksOf(result, "REVIEW").map((t) => t.round_no)).toEqual([1, 1, 1, 2, 2, 2]);
    expect(tasksOf(result, "REVIEW").every((t) => t.tier === "EXTRA")).toBe(true);
    expect(validatePlanData({ ...ctx, tasks: result.plan.tasks })).toEqual([]);
    expect(result.plan.tasks.every((t) => t.remaining_percent === 100 && t.resume_note === null)).toBe(true);
    expect(new Set(result.plan.meta.map((m) => m.task_id))).toEqual(new Set(result.plan.tasks.map((t) => t.task_id)));
    expect(result.plan.meta.every((m) => m.estimated_minutes > 0 && m.estimated_minutes <= 60)).toBe(true);
    expect(result.plan.meta.every((m) => m.estimated_minutes % 10 === 0)).toBe(true);
  });

  it("학습 종류는 세 가지뿐이며 기존 공통 활동 값에 대응한다 (단원별 인출 과업 없음)", async () => {
    const result = await createInitialTaskPreviewer().preview(policyFixture(), { preferences: EXAM });
    expect(new Set(result.groups.map((g) => g.kind))).toEqual(new Set(["LEARN", "EXAM", "REVIEW"]));
    const activity = (kind: string) => new Set(tasksOf(result, kind).map((t) => t.activity));
    expect(activity("LEARN")).toEqual(new Set(["LEARN"]));
    expect(activity("EXAM")).toEqual(new Set(["RECALL"]));
    expect(activity("REVIEW")).toEqual(new Set(["REVIEW"]));
    // 문항을 범위로 갖는 과업은 기출문제풀이뿐이다.
    const questionTasks = result.plan.tasks.filter((t) => t.items.some((i) => i.scope_ref.kind === "QUESTION"));
    expect(new Set(questionTasks.map((t) => t.task_id))).toEqual(new Set(tasksOf(result, "EXAM").map((t) => t.task_id)));
  });

  it("기출과 복습은 과목의 모든 중단원(문제 없는 단원 포함)을 선행조건으로 가진다", async () => {
    const result = await createInitialTaskPreviewer().preview(policyFixture(), { preferences: EXAM });
    for (const t of [...tasksOf(result, "EXAM"), ...tasksOf(result, "REVIEW")]) {
      expect(t.required_unit_ids).toEqual(["u1", "u2", "u3"]);
    }
    expect(tasksOf(result, "LEARN").every((t) => t.required_unit_ids.length === 0)).toBe(true);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: "UNITS_WITHOUT_QUESTIONS", unit_ids: ["u3"] }));
  });

  it("기출 자료가 없으면 전체 학습 뒤 바로 복습으로 넘어가고 안내한다", async () => {
    const ctx = policyFixture();
    ctx.problemSets = []; ctx.questions = [];
    const result = await createInitialTaskPreviewer().preview(ctx);
    expect(phaseSequence(result)).toEqual(["LEARN", "REVIEW"]);
    expect(tasksOf(result, "REVIEW").every((t) => t.required_unit_ids.join() === "u1,u2,u3")).toBe(true);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: "NO_EXAM", scope_id: "ai" }));
  });

  it("여러 기출 자료는 자료별로 따로 묶고, 서로 다른 자료의 문항을 한 과업에 섞지 않는다", async () => {
    const ctx = policyFixture();
    ctx.problemSets.push({ problem_set_id: "final", course_id: "ai", label: "가상 2024 기말고사 기출", question_range_raw: "1-2" });
    ctx.questions.push(
      { question_id: "f1", problem_set_id: "final", label: "1", unit_ids: ["u3"] },
      { question_id: "f2", problem_set_id: "final", label: "2", unit_ids: ["u2", "u3"] },
    );
    const result = await createInitialTaskPreviewer().preview(ctx, { preferences: { exam_set_ids: ["midterm", "final"] } });
    expect(scopesOf(result, "EXAM", "midterm")).toEqual(["q1", "q2", "q3", "q4", "q5"]);
    expect(scopesOf(result, "EXAM", "final")).toEqual(["f1", "f2"]);
    const setOf = new Map(ctx.questions.map((q) => [q.question_id, q.problem_set_id]));
    for (const t of tasksOf(result, "EXAM")) expect(new Set(t.items.map((i) => setOf.get(i.scope_ref.id))).size).toBe(1);
    expect(phaseSequence(result)).toEqual(["LEARN", "EXAM", "REVIEW"]);
    expect(result.diagnostics.some((d) => d.code === "UNITS_WITHOUT_QUESTIONS")).toBe(false);
  });

  it("한 자료가 60분을 넘으면 문항 순서를 지키며 나누고, 총 문항·시간을 보존한다", async () => {
    const result = await createInitialTaskPreviewer().preview(policyFixture(), { preferences: EXAM });
    expect(minutesOf(result, "EXAM")).toEqual([60, 40]);
    const ids = new Set(groupsOf(result, "EXAM").map((g) => g.task_id));
    expect(result.plan.meta.filter((m) => ids.has(m.task_id)).map((m) => m.instruction_text)).toEqual([
      "가상 2025 중간고사 기출 풀이 1/2: 1번, 2번, 3번",
      "가상 2025 중간고사 기출 풀이 2/2: 4번, 5번",
    ]);
  });

  it("4문항 자료는 60+20이 아니라 40+40분으로 나눈다", async () => {
    const ctx = policyFixture();
    ctx.questions = ctx.questions.slice(0, 4);
    const result = await createInitialTaskPreviewer().preview(ctx, { preferences: EXAM });
    expect(minutesOf(result, "EXAM")).toEqual([40, 40]);
  });

  it("짧은 기출 과업은 30분으로 부풀리지 않는다", async () => {
    const ctx = policyFixture();
    ctx.questions = ctx.questions.slice(0, 1);
    const result = await createInitialTaskPreviewer().preview(ctx, { preferences: { ...EXAM, question_minutes: [{ question_id: "q1", estimated_minutes: 10 }] } });
    expect(minutesOf(result, "EXAM")).toEqual([10]);
  });

  it("기출로 지정하지 않은 자료는 이름에 '기출'이 있어도 풀이 과업을 만들지 않고 연습문제로 1차 복습 지침에 넣는다", async () => {
    const result = await createInitialTaskPreviewer().preview(policyFixture());
    expect(tasksOf(result, "EXAM")).toEqual([]);
    expect(phaseSequence(result)).toEqual(["LEARN", "REVIEW"]);
    const instruction = (unitId: string) => result.plan.meta.find((m) => m.task_id === tasksOf(result, "REVIEW", unitId)[0]!.task_id)!.instruction_text;
    // 여러 단원에 걸친 5번은 관련된 두 단원 모두의 복습 지침에 들어간다.
    expect(instruction("u1")).toContain("연습문제: 가상 2025 중간고사 기출 1번, 2번, 3번, 5번");
    expect(instruction("u2")).toContain("연습문제: 가상 2025 중간고사 기출 4번, 5번");
    expect(instruction("u3")).not.toContain("연습문제");
    // 복습 과업의 범위는 중단원 하나뿐이다(#91). 문항을 범위에 넣지 않는다.
    expect(tasksOf(result, "REVIEW").every((t) => t.items.length === 1 && t.items[0]!.scope_ref.kind === "UNIT")).toBe(true);
    expect(result.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "PRACTICE_IN_REVIEW", scope_id: "midterm", question_ids: ["q1", "q2", "q3", "q4", "q5"] }),
      expect.objectContaining({ code: "NO_EXAM", scope_id: "ai" }),
    ]));
  });

  it("기출과 연습문제가 함께 있으면 기출만 풀이 과업이 되고 연습문제는 복습 지침에 들어간다", async () => {
    const ctx = policyFixture();
    ctx.problemSets.push({ problem_set_id: "practice", course_id: "ai", label: "교재 연습문제", question_range_raw: "1-2" });
    ctx.questions.push(
      { question_id: "p1", problem_set_id: "practice", label: "1", unit_ids: ["u3"] },
      { question_id: "p2", problem_set_id: "practice", label: "2", unit_ids: ["u3"] },
    );
    const result = await createInitialTaskPreviewer().preview(ctx, { preferences: EXAM });
    expect(scopesOf(result, "EXAM")).toEqual(["q1", "q2", "q3", "q4", "q5"]);
    const review = tasksOf(result, "REVIEW", "u3")[0]!;
    expect(result.plan.meta.find((m) => m.task_id === review.task_id)!.instruction_text).toContain("연습문제: 교재 연습문제 1번, 2번");
    expect(result.plan.meta.find((m) => m.task_id === tasksOf(result, "REVIEW", "u1")[0]!.task_id)!.instruction_text).not.toContain("연습문제");
  });

  it("문항 없는 자료는 빈 과업을 만들지 않고 안내하며, 입력 자료를 수정하지 않는다", async () => {
    const ctx = policyFixture();
    ctx.problemSets.push({ problem_set_id: "empty", course_id: "ai", label: "빈 기출", question_range_raw: "확인 필요" });
    const before = structuredClone(ctx);
    const result = await createInitialTaskPreviewer().preview(ctx, { preferences: { exam_set_ids: ["midterm", "empty"] } });
    expect(ctx).toEqual(before);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: "EMPTY_PROBLEM_SET", scope_id: "empty" }));
    expect(tasksOf(result, "EXAM", "empty")).toEqual([]);
  });

  it("여러 과목은 과목마다 따로 3단계를 구성하고, 선행조건이 다른 과목 단원을 섞지 않는다", async () => {
    const ctx = withSecondCourse(policyFixture());
    const result = await createInitialTaskPreviewer().preview(ctx, { preferences: EXAM });
    expect(phaseSequence(result, "ai")).toEqual(["LEARN", "EXAM", "REVIEW"]);
    expect(phaseSequence(result, "math")).toEqual(["LEARN", "REVIEW"]);
    for (const t of result.plan.tasks.filter((x) => x.course_id === "math")) {
      expect(t.required_unit_ids.every((id) => id === "m1" || id === "m2")).toBe(true);
    }
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: "NO_EXAM", scope_id: "math" }));
    expect(result.diagnostics.some((d) => d.code === "NO_EXAM" && d.scope_id === "ai")).toBe(false);
    expect(validatePlanData({ ...ctx, tasks: result.plan.tasks })).toEqual([]);
  });

  it("중단원 순서는 배열 순서가 아니라 display_order를 따른다", async () => {
    const ctx = policyFixture();
    ctx.units.reverse();
    const result = await createInitialTaskPreviewer().preview(ctx);
    expect(scopesOf(result, "LEARN")).toEqual(["u1", "u2", "u3"]);
    expect(scopesOf(result, "REVIEW")).toEqual(["u1", "u2", "u3", "u1", "u2", "u3"]);
  });
});

describe("복습 횟수와 학습 분할", () => {
  it("요청한 복습은 기본 포함 최대 3회이며, 차수 순서(1차 전체 → 2차 …)로 만든다", async () => {
    const result = await createInitialTaskPreviewer().preview(policyFixture(), { preferences: { units: [
      { unit_id: "u1", review_count: 3 }, { unit_id: "u2", review_count: 1 },
    ] } });
    const reviews = tasksOf(result, "REVIEW", "u1");
    expect(reviews.map((t) => t.round_no)).toEqual([1, 2, 3]);
    expect(new Set(reviews.map((t) => t.series_id)).size).toBe(1);
    // 복습 기준 과업은 사슬로 잇는다: 1차 → 마지막 학습, 2차 → 1차, 3차 → 2차.
    expect(reviews.map((t) => t.review_anchor_task_id)).toEqual([
      tasksOf(result, "LEARN", "u1").at(-1)!.task_id, reviews[0]!.task_id, reviews[1]!.task_id,
    ]);
    expect(tasksOf(result, "REVIEW", "u3")).toHaveLength(2); // 요청 없는 단원은 기본 2회
    expect(tasksOf(result, "REVIEW").map((t) => `${t.items[0]!.scope_ref.id}:${t.round_no}`)).toEqual([
      "u1:1", "u2:1", "u3:1", "u1:2", "u3:2", "u1:3",
    ]);
  });

  it.each([0, 4, 1.5])("복습 %s회 요청은 오류로 알리고 상한으로 조용히 잘라내지 않는다", async (review_count) => {
    await expect(createInitialTaskPreviewer().preview(policyFixture(), { preferences: { units: [{ unit_id: "u1", review_count }] } })).rejects.toBeInstanceOf(AgentInputError);
  });

  it("학습 강도는 복습 횟수만 바꾼다: 핵심 위주 1 · 기본 2 · 반복 강화 3 (#109·#114, 설계 정리 D3)", async () => {
    const planner = createInitialTaskPreviewer();
    const run = (intensity?: "FOCUSED" | "STANDARD" | "REINFORCED") => planner.preview(policyFixture(), { preferences: EXAM, intensity });
    const [omitted, focused, standard, reinforced] = await Promise.all([run(), run("FOCUSED"), run("STANDARD"), run("REINFORCED")]);
    expect(omitted.intensity).toBe("STANDARD");
    expect(tasksOf(focused, "REVIEW").map((t) => t.round_no)).toEqual([1, 1, 1]);
    for (const r of [omitted, standard]) expect(tasksOf(r, "REVIEW").map((t) => t.round_no)).toEqual([1, 1, 1, 2, 2, 2]);
    expect(tasksOf(reinforced, "REVIEW").map((t) => `${t.items[0]!.scope_ref.id}:${t.round_no}`)).toEqual(["u1:1", "u2:1", "u3:1", "u1:2", "u2:2", "u3:2", "u1:3", "u2:3", "u3:3"]);
    // 학습·기출문제풀이는 강도와 관계없이 같다.
    for (const kind of ["LEARN", "EXAM"]) expect(scopesOf(reinforced, kind)).toEqual(scopesOf(focused, kind));
    const rationale = (r: typeof reinforced, round: number) => r.plan.meta.find((m) => m.task_id === tasksOf(r, "REVIEW").find((t) => t.round_no === round)!.task_id)!.rationale;
    expect(rationale(standard, 2)).toContain("기본 2차 복습");
    expect(rationale(reinforced, 3)).toContain("반복 강화");
  });

  it("단원별 복습 횟수 요청은 학습 강도보다 우선한다", async () => {
    const result = await createInitialTaskPreviewer().preview(policyFixture(), { preferences: { units: [{ unit_id: "u1", review_count: 3 }, { unit_id: "u2", review_count: 1 }] }, intensity: "REINFORCED" });
    expect(tasksOf(result, "REVIEW", "u1")).toHaveLength(3);
    expect(tasksOf(result, "REVIEW", "u2")).toHaveLength(1);
    expect(tasksOf(result, "REVIEW", "u3")).toHaveLength(3);
  });

  it("허용하지 않은 학습 강도는 거부한다", async () => {
    await expect(createInitialTaskPreviewer().preview(policyFixture(), { intensity: "MAX" as never })).rejects.toBeInstanceOf(AgentInputError);
  });

  it("연습문제는 1차 복습에만 붙고 2차 복습에는 반복하지 않는다", async () => {
    const result = await createInitialTaskPreviewer().preview(policyFixture(), { intensity: "REINFORCED" });
    const text = (round: number) => result.plan.meta.find((m) => m.task_id === tasksOf(result, "REVIEW", "u1").find((t) => t.round_no === round)!.task_id)!.instruction_text;
    expect(text(1)).toContain("연습문제");
    expect(text(2)).not.toContain("연습문제");
  });

  it("단원별 문항 수 설정은 더 이상 받지 않는다", async () => {
    await expect(createInitialTaskPreviewer().preview(policyFixture(), { preferences: { units: [{ unit_id: "u1", question_count: 2 }] } } as never)).rejects.toBeInstanceOf(AgentInputError);
  });

  it("분할 학습은 지침과 시간을 보존하고, 기출은 모든 분할 학습 뒤에 온다", async () => {
    const result = await createInitialTaskPreviewer().preview(policyFixture(), { preferences: { ...EXAM, units: [{ unit_id: "u1", learning_parts: [
      { instruction_text: "비정보 탐색의 개념 정리", estimated_minutes: 30 },
      { instruction_text: "비정보 탐색의 예제 풀이", estimated_minutes: 40 },
    ] }] } });
    const ids = new Set(groupsOf(result, "LEARN", "u1").map((g) => g.task_id));
    expect(result.plan.meta.filter((m) => ids.has(m.task_id)).map((m) => [m.instruction_text, m.estimated_minutes])).toEqual([
      ["비정보 탐색의 개념 정리", 30], ["비정보 탐색의 예제 풀이", 40],
    ]);
    expect(phaseSequence(result)).toEqual(["LEARN", "EXAM", "REVIEW"]);
    expect(tasksOf(result, "REVIEW", "u1")[0]!.review_anchor_task_id).toBe(tasksOf(result, "LEARN", "u1").at(-1)!.task_id);
  });

  it.each([5, 15, 45])("10분 단위가 아닌 예상시간 %s분은 반올림하지 않고 거부한다 (#90)", async (minutes) => {
    const planner = createInitialTaskPreviewer();
    await expect(planner.preview(policyFixture(), { preferences: { question_minutes: [{ question_id: "q1", estimated_minutes: minutes }] } })).rejects.toThrow("10분 단위");
    await expect(planner.preview(policyFixture(), { preferences: { units: [{ unit_id: "u1", learning_parts: [{ instruction_text: "개념", estimated_minutes: minutes }] }] } })).rejects.toThrow("10분 단위");
  });

  it("10분 단위 문항 시간으로 묶은 기출 과업도 10분 단위를 지킨다", async () => {
    const result = await createInitialTaskPreviewer().preview(policyFixture(), { preferences: { ...EXAM, question_minutes: [
      { question_id: "q1", estimated_minutes: 10 }, { question_id: "q2", estimated_minutes: 30 }, { question_id: "q3", estimated_minutes: 40 },
    ] } });
    expect(minutesOf(result, "EXAM")).toEqual([40, 40, 40]);
    expect(result.plan.meta.every((m) => m.estimated_minutes % 10 === 0)).toBe(true);
  });

  it("60분 넘는 단일 문항·학습 부분을 시간만 잘라내지 않고 거부한다", async () => {
    const planner = createInitialTaskPreviewer();
    await expect(planner.preview(policyFixture(), { preferences: { question_minutes: [{ question_id: "q1", estimated_minutes: 61 }] } })).rejects.toBeInstanceOf(AgentInputError);
    await expect(planner.preview(policyFixture(), { preferences: { units: [{ unit_id: "u1", learning_parts: [{ instruction_text: "전체 읽기", estimated_minutes: 90 }] }] } })).rejects.toBeInstanceOf(AgentInputError);
  });
});

describe("단원별 예상시간: 과목 중요도 기준 시간(#227) × 강의에서 다룬 주 수의 비율 (#184)", () => {
  const minutesOf = (r: InitialTaskPreview, kind: string, unitId: string) => {
    const ids = new Set(groupsOf(r, kind, unitId).map((g) => g.task_id));
    return r.plan.meta.filter((m) => ids.has(m.task_id)).map((m) => m.estimated_minutes);
  };

  it("중요도 보통(기준 40분)·주 수 3·1·2(평균 2) → 학습 60·20·40분, 복습은 학습의 절반(20~60분)", async () => {
    const r = await createInitialTaskPreviewer().preview(policyFixture(), { preferences: { unit_workloads: [
      { unit_id: "u1", weeks: 3 }, { unit_id: "u2", weeks: 1 }, { unit_id: "u3", weeks: 2 },
    ] }, intensity: "FOCUSED" });
    expect(minutesOf(r, "LEARN", "u1")).toEqual([60]);
    expect(minutesOf(r, "LEARN", "u2")).toEqual([20]);
    expect(minutesOf(r, "LEARN", "u3")).toEqual([40]);
    expect(minutesOf(r, "REVIEW", "u1")).toEqual([30]);
    expect(minutesOf(r, "REVIEW", "u2")).toEqual([20]);
    expect(minutesOf(r, "REVIEW", "u3")).toEqual([20]);
    const learnU1 = tasksOf(r, "LEARN", "u1");
    expect(r.plan.meta.find((m) => m.task_id === learnU1[0]!.task_id)!.rationale).toContain("강의에서 3주 다룬 단원이라 60분");
    expect(r.plan.meta.find((m) => m.task_id === learnU1[0]!.task_id)!.rationale).toContain("중요도 보통 기준 40분");
    expect(r.diagnostics.some((d) => d.code === "NO_WORKLOAD")).toBe(false);
  });

  it("짧은 단원은 학습·복습 20분 아래로, 긴 단원의 복습은 60분 위로 가지 않고, 60분 넘는 학습은 고르게 나눈다", async () => {
    // 평균 7.33주: 20주 단원 40×2.73=109분 → 110분(60+50), 1주 단원 5분 → 하한 20분
    const r = await createInitialTaskPreviewer().preview(policyFixture(), { preferences: { unit_workloads: [
      { unit_id: "u1", weeks: 20 }, { unit_id: "u2", weeks: 1 }, { unit_id: "u3", weeks: 1 },
    ] }, intensity: "FOCUSED" });
    expect(minutesOf(r, "LEARN", "u1")).toEqual([60, 50]);
    expect(minutesOf(r, "LEARN", "u2")).toEqual([20]);
    const learnU1 = tasksOf(r, "LEARN", "u1");
    expect(r.plan.meta.find((m) => m.task_id === learnU1[0]!.task_id)!.instruction_text).toContain("(1/2)");
    // 나눈 학습 뒤의 1차 복습은 마지막 학습 조각을 기준으로 삼는다
    expect(tasksOf(r, "REVIEW", "u1")[0]!.review_anchor_task_id).toBe(learnU1.at(-1)!.task_id);
    expect(minutesOf(r, "REVIEW", "u1")).toEqual([60]);
    expect(minutesOf(r, "REVIEW", "u2")).toEqual([20]);
  });

  it("근거가 없으면 중요도 기준 시간 그대로(보통: 학습 40·복습 20)이고 안내한다", async () => {
    const r = await createInitialTaskPreviewer().preview(policyFixture(), { intensity: "FOCUSED" });
    for (const u of ["u1", "u2", "u3"]) {
      expect(minutesOf(r, "LEARN", u)).toEqual([40]);
      expect(minutesOf(r, "REVIEW", u)).toEqual([20]);
    }
    expect(r.diagnostics).toContainEqual(expect.objectContaining({ code: "NO_WORKLOAD", scope_id: "ai", unit_ids: ["u1", "u2", "u3"] }));
    expect(r.diagnostics.find((d) => d.code === "NO_WORKLOAD")!.message).toContain("중요도(보통) 기준 시간(학습 40분·복습 20분)");
  });

  it("과목 중요도가 학습 기준 시간을 정한다 — 낮음 30 · 보통 40 · 높음 50분 (#227 선택지 C)", async () => {
    for (const [level, learn, review] of [["LOW", 30, 20], ["NORMAL", 40, 20], ["HIGH", 50, 30]] as const) {
      const ctx = policyFixture();
      ctx.courses[0] = { ...ctx.courses[0]!, priority_level: level };
      const r = await createInitialTaskPreviewer().preview(ctx, { intensity: "FOCUSED" });
      expect(minutesOf(r, "LEARN", "u1")).toEqual([learn]);
      expect(minutesOf(r, "REVIEW", "u1")).toEqual([review]);
    }
  });

  it("일부 단원만 근거가 있으면 나머지는 과목 평균(= 중요도 기준 40분)으로 보고, 그 단원을 안내한다", async () => {
    const r = await createInitialTaskPreviewer().preview(policyFixture(), { preferences: { unit_workloads: [
      { unit_id: "u1", weeks: 4 }, { unit_id: "u2", weeks: 2 },
    ] }, intensity: "FOCUSED" });
    expect(minutesOf(r, "LEARN", "u1")).toEqual([50]);
    expect(minutesOf(r, "LEARN", "u2")).toEqual([30]);
    expect(minutesOf(r, "LEARN", "u3")).toEqual([40]);
    expect(r.diagnostics).toContainEqual(expect.objectContaining({ code: "NO_WORKLOAD", unit_ids: ["u3"] }));
  });

  it("직접 지정한 학습 분할이 주 수 계산보다 우선하고, 잘못된 근거는 거부한다", async () => {
    const r = await createInitialTaskPreviewer().preview(policyFixture(), { preferences: {
      unit_workloads: [{ unit_id: "u1", weeks: 5 }],
      units: [{ unit_id: "u1", learning_parts: [{ instruction_text: "한 번에", estimated_minutes: 50 }] }],
    }, intensity: "FOCUSED" });
    expect(minutesOf(r, "LEARN", "u1")).toEqual([50]);
    const planner = createInitialTaskPreviewer();
    await expect(planner.preview(policyFixture(), { preferences: { unit_workloads: [{ unit_id: "missing", weeks: 1 }] } })).rejects.toThrow("존재하지 않는 참조");
    await expect(planner.preview(policyFixture(), { preferences: { unit_workloads: [{ unit_id: "u1", weeks: 0 }] } })).rejects.toBeInstanceOf(AgentInputError);
  });
});

describe("입력·참조 검증과 자연어 해석 연결점", () => {
  it("존재하지 않는 단원·자료·문항 설정을 거부한다", async () => {
    const planner = createInitialTaskPreviewer();
    await expect(planner.preview(policyFixture(), { preferences: { units: [{ unit_id: "missing" }] } })).rejects.toThrow("존재하지 않는 참조");
    await expect(planner.preview(policyFixture(), { preferences: { exam_set_ids: ["missing"] } })).rejects.toThrow("존재하지 않는 참조");
    await expect(planner.preview(policyFixture(), { preferences: { question_minutes: [{ question_id: "missing", estimated_minutes: 20 }] } })).rejects.toThrow("존재하지 않는 참조");
  });

  it("잘못된 소속과 중복·모호한 순서는 계획을 만들기 전에 거부한다", async () => {
    const planner = createInitialTaskPreviewer();
    const badReference = policyFixture();
    badReference.questions[0]!.unit_ids = ["missing"];
    await expect(planner.preview(badReference)).rejects.toBeInstanceOf(AgentInputError);
    const duplicateOrder = policyFixture();
    duplicateOrder.units[1]!.display_order = 1;
    await expect(planner.preview(duplicateOrder)).rejects.toThrow("중단원 순서");
    const duplicateRefs = policyFixture();
    duplicateRefs.questions[0]!.unit_ids = ["u1", "u1"];
    await expect(planner.preview(duplicateRefs)).rejects.toThrow("중복");
    const crossCourse = withSecondCourse(policyFixture());
    crossCourse.questions[0]!.unit_ids = ["m1"];
    await expect(planner.preview(crossCourse)).rejects.toThrow("다른 과목");
  });

  it("중복 설정과 범위 없는 과목을 거부한다", async () => {
    const planner = createInitialTaskPreviewer();
    await expect(planner.preview(policyFixture(), { preferences: { units: [{ unit_id: "u1" }, { unit_id: "u1" }] } })).rejects.toThrow("중복");
    await expect(planner.preview(policyFixture(), { preferences: { exam_set_ids: ["midterm", "midterm"] } })).rejects.toThrow("중복");
    const ctx = policyFixture();
    ctx.units = []; ctx.questions = [];
    await expect(planner.preview(ctx)).rejects.toThrow("학습범위");
  });

  it("자연어가 없으면 기본 정책을 쓰고 해석기를 호출하지 않는다", async () => {
    const interpretRequest = vi.fn();
    await createInitialTaskPreviewer({ interpretRequest }).preview(policyFixture(), { user_request: "  " });
    expect(interpretRequest).not.toHaveBeenCalled();
  });

  it("자연어 해석기 없이 요청을 받으면 무시하지 않고 오류를 알린다", async () => {
    await expect(createInitialTaskPreviewer().preview(policyFixture(), { user_request: "비정보 탐색을 둘로 나눠줘" })).rejects.toThrow("해석기가 아직 연결되지 않았습니다");
  });

  it("주입한 해석기의 구조화 결과를 검증한 뒤 적용한다 (외부 API 호출 없음)", async () => {
    const ctx = policyFixture();
    const before = structuredClone(ctx);
    const interpretRequest = vi.fn(async (copy: PlanContext, _request: string) => {
      copy.units[0]!.name = "해석기 내부 변경";
      return { units: [{ unit_id: "u1", learning_parts: [
        { instruction_text: "개념", estimated_minutes: 30 }, { instruction_text: "예제", estimated_minutes: 30 },
      ] }] };
    });
    const result = await createInitialTaskPreviewer({ interpretRequest }).preview(ctx, { user_request: "  비정보 탐색을 개념·예제로 나눠줘  " });
    expect(interpretRequest.mock.calls[0]![1]).toBe("비정보 탐색을 개념·예제로 나눠줘");
    expect(tasksOf(result, "LEARN", "u1")).toHaveLength(2);
    expect(ctx).toEqual(before);
    expect(result.user_request).toBe("비정보 탐색을 개념·예제로 나눠줘");
  });

  it("해석기의 잘못된 결과·알 수 없는 필드·실패를 조용히 기본값으로 바꾸지 않는다", async () => {
    const request = { user_request: "복습 횟수 변경" };
    await expect(createInitialTaskPreviewer({ interpretRequest: async () => ({ units: [{ unit_id: "u1", review_count: 4 }] }) }).preview(policyFixture(), request)).rejects.toBeInstanceOf(AgentInputError);
    await expect(createInitialTaskPreviewer({ interpretRequest: async () => ({ availability: [] }) }).preview(policyFixture(), request)).rejects.toBeInstanceOf(AgentInputError);
    await expect(createInitialTaskPreviewer({ interpretRequest: async () => { throw new Error("해석 실패"); } }).preview(policyFixture(), request)).rejects.toThrow("해석 실패");
  });

  it("자연어와 직접 설정의 우선순위를 임의로 결정하지 않는다", async () => {
    const interpretRequest = vi.fn();
    await expect(createInitialTaskPreviewer({ interpretRequest }).preview(policyFixture(), { user_request: "문제를 늘려줘", preferences: {} })).rejects.toThrow("하나만 전달");
    expect(interpretRequest).not.toHaveBeenCalled();
  });

  it("생성 결과도 기존 공통 검증을 통과해야 한다", async () => {
    await expect(createInitialTaskPreviewer({ newId: (prefix) => prefix }).preview(policyFixture())).rejects.toBeInstanceOf(AgentOutputError);
  });
});
