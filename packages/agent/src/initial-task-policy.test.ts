import { validatePlanData } from "@swan/contracts";
import { describe, expect, it, vi } from "vitest";
import { createInitialTaskPreviewer, type InitialTaskPreview } from "./initial-task-policy";
import { policyFixture } from "./initial-task-policy.fixture";
import { AgentInputError, AgentOutputError } from "./validated";
import type { PlanContext } from "./types";

const groupsOf = (r: InitialTaskPreview, kind: string, unitId?: string) =>
  r.groups.filter((g) => g.kind === kind && (!unitId || ("unit_id" in g && g.unit_id === unitId)));
const tasksOf = (r: InitialTaskPreview, kind: string, unitId?: string) => {
  const ids = new Set(groupsOf(r, kind, unitId).map((g) => g.task_id));
  return r.plan.tasks.filter((t) => ids.has(t.task_id));
};
const questionsOf = (r: InitialTaskPreview, kind: string, unitId?: string) =>
  tasksOf(r, kind, unitId).flatMap((t) => t.items.map((i) => i.scope_ref.id));

describe("API 없는 최초 과업 정책", () => {
  it("모든 중단원을 학습하고 기본 2문항·복습 1회를 구성하며, 문제 없는 단원도 남긴다", async () => {
    const ctx = policyFixture();
    const result = await createInitialTaskPreviewer().preview(ctx);
    expect(tasksOf(result, "LEARN").flatMap((t) => t.items.map((i) => i.scope_ref.id))).toEqual(["u1", "u2", "u3"]);
    expect(questionsOf(result, "UNIT_RECALL", "u1")).toEqual(["q1", "q2"]);
    expect(questionsOf(result, "UNIT_RECALL", "u2")).toEqual(["q4", "q5"]);
    expect(tasksOf(result, "UNIT_RECALL", "u3")).toEqual([]);
    expect(tasksOf(result, "REVIEW")).toHaveLength(3);
    expect(tasksOf(result, "REVIEW").every((t) => t.tier === "EXTRA" && t.round_no === 1)).toBe(true);
    expect(result.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "NO_QUESTIONS", scope_id: "u3" }),
      expect.objectContaining({ code: "UNSELECTED_QUESTIONS", scope_id: "u1", question_ids: ["q3"] }),
    ]));
    expect(validatePlanData({ ...ctx, tasks: result.plan.tasks })).toEqual([]);
    expect(result.plan.tasks.every((t) => t.remaining_percent === 100 && t.resume_note === null)).toBe(true);
    expect(new Set(result.plan.meta.map((m) => m.task_id))).toEqual(new Set(result.plan.tasks.map((t) => t.task_id)));
    expect(result.plan.meta.every((m) => m.estimated_minutes > 0 && m.estimated_minutes <= 60)).toBe(true);
    // 기출이라는 자료 이름만으로 한 회분 풀이를 몰래 추가하지 않는다.
    expect(tasksOf(result, "EXAM")).toEqual([]);
  });

  it("사용자가 문항 수를 조정할 수 있고, 부족한 문제를 생성하거나 완료 처리하지 않는다", async () => {
    const result = await createInitialTaskPreviewer().preview(policyFixture(), { preferences: { units: [
      { unit_id: "u1", question_count: 1 }, { unit_id: "u2", question_count: 5 },
    ] } });
    expect(questionsOf(result, "UNIT_RECALL", "u1")).toEqual(["q1"]);
    expect(questionsOf(result, "UNIT_RECALL", "u2")).toEqual(["q4", "q5"]);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: "QUESTION_SHORTAGE", scope_id: "u2" }));
    expect(result.plan.tasks.every((t) => t.remaining_percent === 100)).toBe(true);
  });

  it("요청한 복습은 기본 포함 최대 3회이며 같은 반복 묶음의 차수를 유지한다", async () => {
    const result = await createInitialTaskPreviewer().preview(policyFixture(), { preferences: { units: [{ unit_id: "u1", review_count: 3 }] } });
    const reviews = tasksOf(result, "REVIEW", "u1");
    expect(reviews.map((t) => t.round_no)).toEqual([1, 2, 3]);
    expect(new Set(reviews.map((t) => t.series_id)).size).toBe(1);
    expect(reviews.every((t) => t.required_unit_ids.includes("u1") && t.review_anchor_task_id !== null)).toBe(true);
    expect(tasksOf(result, "REVIEW", "u2")).toHaveLength(1);
  });

  it.each([0, 4, 1.5])("복습 %s회 요청은 오류로 알리고 상한으로 조용히 잘라내지 않는다", async (review_count) => {
    await expect(createInitialTaskPreviewer().preview(policyFixture(), { preferences: { units: [{ unit_id: "u1", review_count }] } })).rejects.toBeInstanceOf(AgentInputError);
  });

  it.each([0, -1, 1.5])("잘못된 문항 수 %s는 거부한다", async (question_count) => {
    await expect(createInitialTaskPreviewer().preview(policyFixture(), { preferences: { units: [{ unit_id: "u1", question_count }] } })).rejects.toBeInstanceOf(AgentInputError);
  });

  it("종합문제는 마지막 관련 중단원에 한 번만 귀속하며 모든 관련 단원을 선행조건으로 유지한다", async () => {
    const ctx = policyFixture();
    ctx.units.reverse(); // 배열 순서가 아니라 display_order가 기준
    const result = await createInitialTaskPreviewer().preview(ctx);
    const composite = result.plan.tasks.filter((t) => t.items.some((i) => i.scope_ref.id === "q5"));
    expect(composite).toHaveLength(1);
    expect(new Set(composite[0]!.required_unit_ids)).toEqual(new Set(["u1", "u2"]));
    expect(result.groups).toContainEqual({ task_id: composite[0]!.task_id, kind: "UNIT_RECALL", unit_id: "u2" });
  });

  it("전체 기출은 2문항 제한 없이 모든 문항을 보존하고, 문제 없는 단원까지 선행학습에 넣는다", async () => {
    const ctx = policyFixture();
    const result = await createInitialTaskPreviewer().preview(ctx, { preferences: { whole_exam_set_ids: ["midterm"] } });
    expect(questionsOf(result, "EXAM")).toEqual(["q1", "q2", "q3", "q4", "q5"]);
    expect(tasksOf(result, "EXAM").every((t) => t.required_unit_ids.join() === "u1,u2,u3")).toBe(true);
    expect(tasksOf(result, "UNIT_RECALL")).toEqual([]);
    const ids = new Set(groupsOf(result, "EXAM").map((g) => g.task_id));
    expect(result.plan.meta.filter((m) => ids.has(m.task_id)).map((m) => m.estimated_minutes)).toEqual([60, 40]);
  });

  it("4문항을 40+40분으로 나누고, 문항과 총 예상시간을 보존한다", async () => {
    const ctx = policyFixture();
    ctx.questions.push({ question_id: "q6", problem_set_id: "midterm", label: "6", unit_ids: ["u1"] });
    const result = await createInitialTaskPreviewer().preview(ctx, { preferences: { units: [{ unit_id: "u1", question_count: 4 }] } });
    expect(questionsOf(result, "UNIT_RECALL", "u1")).toEqual(["q1", "q2", "q3", "q6"]);
    const ids = new Set(groupsOf(result, "UNIT_RECALL", "u1").map((g) => g.task_id));
    expect(result.plan.meta.filter((m) => ids.has(m.task_id)).map((m) => m.estimated_minutes)).toEqual([40, 40]);
  });

  it("분할 학습은 지정된 지침과 시간을 보존하고 인출 2문항을 분할 개수만큼 늘리지 않는다", async () => {
    const result = await createInitialTaskPreviewer().preview(policyFixture(), { preferences: { units: [{ unit_id: "u1", learning_parts: [
      { instruction_text: "비정보 탐색의 개념 정리", estimated_minutes: 30 },
      { instruction_text: "비정보 탐색의 예제 풀이", estimated_minutes: 40 },
    ] }] } });
    const ids = new Set(groupsOf(result, "LEARN", "u1").map((g) => g.task_id));
    expect(result.plan.meta.filter((m) => ids.has(m.task_id)).map((m) => [m.instruction_text, m.estimated_minutes])).toEqual([
      ["비정보 탐색의 개념 정리", 30], ["비정보 탐색의 예제 풀이", 40],
    ]);
    expect(questionsOf(result, "UNIT_RECALL", "u1")).toHaveLength(2);
    expect(tasksOf(result, "REVIEW", "u1")[0]!.review_anchor_task_id).toBe(tasksOf(result, "LEARN", "u1").at(-1)!.task_id);
  });

  it("짧은 과업은 30분으로 부풀리지 않는다", async () => {
    const result = await createInitialTaskPreviewer().preview(policyFixture(), { preferences: {
      units: [{ unit_id: "u1", question_count: 1 }], question_minutes: [{ question_id: "q1", estimated_minutes: 10 }],
    } });
    const task = tasksOf(result, "UNIT_RECALL", "u1")[0]!;
    expect(result.plan.meta.find((m) => m.task_id === task.task_id)!.estimated_minutes).toBe(10);
  });

  it("60분 넘는 단일 문항·학습 부분을 시간만 잘라내지 않고 거부한다", async () => {
    const planner = createInitialTaskPreviewer();
    await expect(planner.preview(policyFixture(), { preferences: { question_minutes: [{ question_id: "q1", estimated_minutes: 61 }] } })).rejects.toBeInstanceOf(AgentInputError);
    await expect(planner.preview(policyFixture(), { preferences: { units: [{ unit_id: "u1", learning_parts: [{ instruction_text: "전체 읽기", estimated_minutes: 90 }] }] } })).rejects.toBeInstanceOf(AgentInputError);
  });

  it("입력 자료를 수정하지 않으며 자료가 없는 기출 요청은 진단으로 알린다", async () => {
    const ctx = policyFixture();
    ctx.problemSets.push({ problem_set_id: "empty", course_id: "ai", label: "빈 기출", question_range_raw: "확인 필요" });
    const before = structuredClone(ctx);
    const result = await createInitialTaskPreviewer().preview(ctx, { preferences: { whole_exam_set_ids: ["empty"] } });
    expect(ctx).toEqual(before);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: "EMPTY_EXAM", scope_id: "empty" }));
    expect(tasksOf(result, "EXAM")).toEqual([]);
  });
});

describe("입력·참조 검증과 자연어 해석 연결점", () => {
  it("존재하지 않는 단원·자료·문항 설정을 거부한다", async () => {
    const planner = createInitialTaskPreviewer();
    await expect(planner.preview(policyFixture(), { preferences: { units: [{ unit_id: "missing" }] } })).rejects.toThrow("존재하지 않는 참조");
    await expect(planner.preview(policyFixture(), { preferences: { whole_exam_set_ids: ["missing"] } })).rejects.toThrow("존재하지 않는 참조");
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
    const crossCourse = policyFixture();
    crossCourse.courses.push({ course_id: "math", name: "수학", exam_date: "2026-12-11", priority_level: "NORMAL" });
    crossCourse.chapters.push({ chapter_id: "math-ch", course_id: "math", name: "행렬" });
    crossCourse.units.push({ unit_id: "math-u", chapter_id: "math-ch", name: "행렬 연산", display_order: 1 });
    crossCourse.questions[0]!.unit_ids = ["math-u"];
    await expect(planner.preview(crossCourse)).rejects.toThrow("다른 과목");
  });

  it("중복 설정과 범위 없는 과목을 거부한다", async () => {
    const planner = createInitialTaskPreviewer();
    await expect(planner.preview(policyFixture(), { preferences: { units: [{ unit_id: "u1" }, { unit_id: "u1" }] } })).rejects.toThrow("중복");
    await expect(planner.preview(policyFixture(), { preferences: { whole_exam_set_ids: ["midterm", "midterm"] } })).rejects.toThrow("중복");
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
      return { units: [{ unit_id: "u1", question_count: 1, learning_parts: [
        { instruction_text: "개념", estimated_minutes: 30 }, { instruction_text: "예제", estimated_minutes: 30 },
      ] }] };
    });
    const result = await createInitialTaskPreviewer({ interpretRequest }).preview(ctx, { user_request: "  비정보 탐색을 개념·예제로 나눠줘  " });
    expect(interpretRequest.mock.calls[0]![1]).toBe("비정보 탐색을 개념·예제로 나눠줘");
    expect(tasksOf(result, "LEARN", "u1")).toHaveLength(2);
    expect(questionsOf(result, "UNIT_RECALL", "u1")).toHaveLength(1);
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
