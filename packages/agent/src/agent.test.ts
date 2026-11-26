import { Course, type Task } from "@swan/contracts";
import { describe, expect, it } from "vitest";
import {
  AgentInputError,
  AgentOutputError,
  createMockAgent,
  createSwanAgent,
  DEFAULT_STUDY_INTENSITY,
  type PlanContext,
  type StudyIntensity,
  type SwanAgent,
  withValidation,
} from "./index";

const fe = Course.parse({ course_id: "c-fe", name: "금융공학", exam_date: "2026-12-10", priority_level: "HIGH" });
const la = Course.parse({ course_id: "c-la", name: "선형대수", exam_date: "2026-12-12" });
const empty = (courses: Course[] = [fe]): PlanContext => ({ courses, chapters: [], units: [], problemSets: [], questions: [] });

/** S01 흐름 그대로: 실라버스 → 문제 리스트 → 최초 블록 */
async function fullContext(agent: SwanAgent = createSwanAgent()) {
  let ctx = empty();
  const syl = await agent.parseSyllabus(fe, "SYLLABUS", "아무 텍스트", ctx);
  ctx = { ...ctx, chapters: syl.chapters, units: syl.units };
  const pl = await agent.parseProblemList(fe, "아무 텍스트", ctx);
  ctx = { ...ctx, problemSets: pl.problemSets, questions: pl.questions };
  return ctx;
}

describe("mock 에이전트 (고정 예시, 명세 §8 형태)", () => {
  it("실제 실라버스가 있는 사용자: 텍스트와 상관없이 고정 Chapter/StudyUnit을 과목에 연결해 돌려준다", async () => {
    const agent = createSwanAgent();
    const a = await agent.parseSyllabus(fe, "SYLLABUS", "실라버스 A", empty());
    const b = await agent.parseSyllabus(fe, "SYLLABUS", "전혀 다른 텍스트", empty());
    expect(a.chapters.map((c) => c.name)).toEqual(b.chapters.map((c) => c.name));
    expect(a.chapters.every((c) => c.course_id === fe.course_id)).toBe(true);
    expect(a.units.map((u) => u.name)).toEqual(["바이노미얼 모델", "블랙-숄즈 모형", "VaR"]);
    expect(a.chapters[0]!.chapter_id).not.toBe(b.chapters[0]!.chapter_id); // ID는 코드가 매번 생성
  });

  it("실라버스가 없는 사용자: 짭라버스는 경고로 구분해 알려준다", async () => {
    const r = await createSwanAgent().parseSyllabus(fe, "PSEUDO_SYLLABUS", "교안 요약", empty());
    expect(r.warnings.some((w) => w.includes("가상 실라버스"))).toBe(true);
  });

  it("연습문제 자료를 보유한 사용자: 기존 문항 3–5번을 단원에 연결한다 (새 문제 생성 아님)", async () => {
    const ctx = await fullContext();
    expect(ctx.problemSets[0]).toMatchObject({ label: "2025년 기출", question_range_raw: "3-5" });
    expect(ctx.questions.map((q) => q.label)).toEqual(["3", "4", "5"]);
    const unitIds = new Set(ctx.units.map((u) => u.unit_id));
    expect(ctx.questions.every((q) => q.unit_ids.every((id) => unitIds.has(id)))).toBe(true);
  });

  it("학습범위 없이 문제 리스트를 먼저 내면 빈 결과 + 경고", async () => {
    const r = await createSwanAgent().parseProblemList(fe, "문제", empty());
    expect(r.questions).toEqual([]);
    expect(r.warnings[0]).toContain("학습범위");
  });

  it("최초 블록: 학습→인출 선행, 복습은 학습을 기준으로, 블록마다 예상시간·지침", async () => {
    const ctx = await fullContext();
    const { tasks, meta } = await createSwanAgent().buildInitialTasks(ctx);
    expect(tasks.map((t) => t.activity).sort()).toEqual(["LEARN", "LEARN", "LEARN", "RECALL", "REVIEW", "REVIEW"]);
    const recall = tasks.find((t) => t.activity === "RECALL")!;
    const learnedUnits = tasks.filter((t) => t.activity === "LEARN").flatMap((t) => t.items.map((i) => i.scope_ref.id));
    expect(recall.required_unit_ids.every((u) => learnedUnits.includes(u))).toBe(true);
    expect(tasks.every((t) => t.remaining_percent === 100 && t.resume_note === null)).toBe(true);
    expect(meta.map((m) => m.task_id).sort()).toEqual(tasks.map((t) => t.task_id).sort());
    expect(meta.find((m) => m.task_id === recall.task_id)?.instruction_text).toBe("2025년 기출 3·4·5번 풀이");
  });

  it("추가 블록 요청: 기존 블록은 그대로, 같은 묶음이면 다음 차수", async () => {
    const agent = createSwanAgent();
    const ctx = await fullContext(agent);
    const initial = (await agent.buildInitialTasks(ctx)).tasks;
    const first = await agent.buildExtraTasks(ctx, initial, "바이노미얼 모델을 한 번 더 연습하고 싶어");
    expect(first.tasks).toHaveLength(1);
    expect(first.tasks[0]).toMatchObject({ activity: "RECALL", tier: "EXTRA", round_no: 1 });
    const second = await agent.buildExtraTasks(ctx, [...initial, ...first.tasks], "한 번 더");
    expect(second.tasks[0]).toMatchObject({ series_id: first.tasks[0]!.series_id, round_no: 2 });
  });
});

describe("출력 검증 (zod + validatePlanData) — 실패하면 에러", () => {
  /** mock 결과를 일부 망가뜨리는 가짜 구현 */
  const tampered = (patch: Partial<SwanAgent>): SwanAgent => withValidation({ ...createMockAgent(), ...patch });

  it("최초 과업의 예상시간을 저장 전에 10분 단위로 올린다", async () => {
    const ctx = await fullContext();
    const inner = createMockAgent();
    const agent = tampered({
      async buildInitialTasks(c) {
        const result = await inner.buildInitialTasks(c);
        return { ...result, meta: result.meta.map((m) => ({ ...m, estimated_minutes: 17 })) };
      },
    });
    const result = await agent.buildInitialTasks(ctx);
    expect(result.meta.map((m) => m.estimated_minutes)).toEqual(result.tasks.map(() => 20));
  });

  it("빈 텍스트는 입력 에러", async () => {
    await expect(createSwanAgent().parseSyllabus(fe, "SYLLABUS", "   ", empty())).rejects.toThrow(AgentInputError);
  });

  it("U5 제외 필드가 섞인 단원은 거부 (SCHEMA)", async () => {
    const inner = createMockAgent();
    const agent = tampered({
      async parseSyllabus(...args) {
        const r = await inner.parseSyllabus(...args);
        return { ...r, units: r.units.map((u) => ({ ...u, prior_studied: true })) };
      },
    });
    const err = await agent.parseSyllabus(fe, "SYLLABUS", "x", empty()).catch((e) => e);
    expect(err).toBeInstanceOf(AgentOutputError);
    expect((err as AgentOutputError).issues[0]!.code).toBe("SCHEMA");
  });

  it("요청한 과목이 아닌 과목에 붙인 챕터는 거부 (WRONG_COURSE)", async () => {
    const inner = createMockAgent();
    const agent = tampered({
      async parseSyllabus(_c, kind, text, ctx) {
        return inner.parseSyllabus(la, kind, text, ctx);
      },
    });
    const err = await agent.parseSyllabus(fe, "SYLLABUS", "x", empty([fe, la])).catch((e) => e);
    expect((err as AgentOutputError).issues.map((i) => i.code)).toContain("WRONG_COURSE");
  });

  it("존재하지 않는 범위를 참조한 블록은 거부 (MISSING_REF)", async () => {
    const ctx = await fullContext();
    const inner = createMockAgent();
    const agent = tampered({
      async buildInitialTasks(c) {
        const r = await inner.buildInitialTasks(c);
        const [t, ...rest] = r.tasks;
        const broken: Task = { ...t!, items: t!.items.map((i) => ({ ...i, scope_ref: { kind: "UNIT", id: "없는-단원" } })) };
        return { ...r, tasks: [broken, ...rest] };
      },
    });
    const err = await agent.buildInitialTasks(ctx).catch((e) => e);
    expect((err as AgentOutputError).issues.map((i) => i.code)).toContain("MISSING_REF");
  });

  it("기존 블록과 (series_id, round_no)가 겹치는 추가 블록은 거부", async () => {
    const ctx = await fullContext();
    const inner = createMockAgent();
    const initial = (await inner.buildInitialTasks(ctx)).tasks;
    const agent = tampered({
      async buildExtraTasks(c, existing, req) {
        const r = await inner.buildExtraTasks(c, existing, req);
        return { ...r, tasks: r.tasks.map((t) => ({ ...t, series_id: initial[0]!.series_id, round_no: 1 })) };
      },
    });
    const err = await agent.buildExtraTasks(ctx, initial, "더").catch((e) => e);
    expect((err as AgentOutputError).issues.map((i) => i.code)).toContain("DUPLICATE_SERIES_ROUND");
  });

  it("예상시간·지침이 빠진 블록, 이미 진행된 것처럼 나온 새 블록은 거부", async () => {
    const ctx = await fullContext();
    const inner = createMockAgent();
    const agent = tampered({
      async buildInitialTasks(c) {
        const r = await inner.buildInitialTasks(c);
        return { tasks: r.tasks.map((t, i) => (i === 0 ? { ...t, remaining_percent: 30 } : t)), meta: r.meta.slice(1) };
      },
    });
    const err = await agent.buildInitialTasks(ctx).catch((e) => e);
    expect((err as AgentOutputError).issues.map((i) => i.code)).toEqual(expect.arrayContaining(["META_MISMATCH", "NOT_FRESH"]));
  });
});

describe("학습 강도 전달 (F04, #113)", () => {
  /** 구현체가 받은 options를 기록하는 에이전트 (검증 래퍼 안쪽) */
  const recording = () => {
    const inner = createMockAgent();
    const seen: unknown[] = [];
    const agent = withValidation({
      ...inner,
      async buildInitialTasks(c, options) {
        seen.push(options);
        return inner.buildInitialTasks(c, options);
      },
    });
    return { agent, seen };
  };

  it("명시한 강도는 구현체에 그대로, 생략하면 기본값(STANDARD)으로 채워 넘긴다", async () => {
    const ctx = await fullContext();
    const { agent, seen } = recording();
    await agent.buildInitialTasks(ctx, { intensity: "REINFORCED" });
    await agent.buildInitialTasks(ctx, { intensity: "FOCUSED" });
    await agent.buildInitialTasks(ctx);
    expect(seen).toEqual([{ intensity: "REINFORCED" }, { intensity: "FOCUSED" }, { intensity: DEFAULT_STUDY_INTENSITY }]);
    expect(DEFAULT_STUDY_INTENSITY).toBe("STANDARD");
  });

  it("허용하지 않은 강도는 구현체를 부르지 않고 AgentInputError", async () => {
    const ctx = await fullContext();
    const { agent, seen } = recording();
    const err = await agent.buildInitialTasks(ctx, { intensity: "MAX" as StudyIntensity }).catch((e) => e);
    expect(err).toBeInstanceOf(AgentInputError);
    expect((err as Error).message).toContain("FOCUSED, STANDARD, REINFORCED");
    expect(seen).toEqual([]);
  });
});
