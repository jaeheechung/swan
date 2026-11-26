/**
 * Mock SwanAgent — 실제 LLM을 호출하지 않고, 붙여넣은 텍스트와 상관없이 고정된 예시 결과를 돌려줍니다.
 * 결과 형태는 명세 §8(Data 3·4·7)을 정확히 따르며, withValidation으로 감싸 검증한 뒤에만 씁니다.
 *
 * TODO(LLM 파트): 실제 구현으로 교체
 *   - parseSyllabus / parseProblemList: 외부 AI 아웃풋 텍스트를 실제로 해석 (F02·F03)
 *   - buildInitialTasks: 활동·차수·반복 횟수·수행 지침을 LLM이 구성 (F04)
 *   - buildExtraTasks: 사용자 요청을 해석해 새 블록 구성 (F09)
 *   ID는 LLM 출력이 아니라 코드(newId)로 부여하세요.
 */
import { randomUUID } from "node:crypto";
import type { Activity, Course, Task, TaskItem, Tier } from "@swan/contracts";
import type { BuildTasksResult, PlanContext, SwanAgent, TaskBlockMeta } from "./types";

export interface MockAgentOptions {
  /** 테스트에서 결정적인 ID를 쓰고 싶을 때 */
  newId?: (prefix: string) => string;
}

/** 고정 예시: 실라버스 해석 결과 (Chapter → 중단원) */
const FIXED_SYLLABUS = [
  { chapter: "Ch.3 파생상품", units: ["바이노미얼 모델", "블랙-숄즈 모형"] },
  { chapter: "Ch.4 위험관리", units: ["VaR"] },
] as const;

/** 고정 예시: 기보유 문제에서 추출한 태스크 리스트 */
const FIXED_PROBLEM_LIST = { label: "2025년 기출", range: "3-5", questions: ["3", "4", "5"] } as const;

// 구현 가정(mock 전용): 활동별 초기 예상시간(분). 실제 값은 LLM 파트·F08 보정 정책이 결정
const MOCK_MINUTES = { LEARN: 60, RECALL_PER_QUESTION: 20, REVIEW: 30 } as const;

export function createMockAgent(opts: MockAgentOptions = {}): SwanAgent {
  const newId = opts.newId ?? ((prefix: string) => `${prefix}_${randomUUID()}`);

  function makeTask(
    course: Course,
    activity: Activity,
    tier: Tier,
    scope: TaskItem["scope_ref"][],
    o: { series_id?: string; round_no?: number; required_unit_ids?: string[]; review_anchor_task_id?: string | null } = {},
  ): Task {
    const task_id = newId("task");
    return {
      task_id,
      series_id: o.series_id ?? newId("series"),
      course_id: course.course_id,
      activity,
      round_no: o.round_no ?? 1,
      tier,
      required_unit_ids: o.required_unit_ids ?? [],
      review_anchor_task_id: o.review_anchor_task_id ?? null,
      remaining_percent: 100,
      resume_note: null,
      items: scope.map((scope_ref, order) => ({ item_id: newId("item"), task_id, scope_ref, order })),
    };
  }

  const meta = (task: Task, estimated_minutes: number, instruction_text: string, rationale: string): TaskBlockMeta => ({
    task_id: task.task_id,
    estimated_minutes,
    instruction_text,
    rationale: `[mock] ${rationale}`,
  });

  const unitsOfCourse = (ctx: PlanContext, courseId: string) => {
    const chapterIds = new Set(ctx.chapters.filter((c) => c.course_id === courseId).map((c) => c.chapter_id));
    return ctx.units.filter((u) => chapterIds.has(u.chapter_id)).sort((a, b) => a.display_order - b.display_order);
  };

  const fixedSyllabus = (course: Course, ctx: PlanContext) => {
    const chapters = FIXED_SYLLABUS.map((c) => ({ chapter_id: newId("chapter"), course_id: course.course_id, name: c.chapter }));
    const start = unitsOfCourse(ctx, course.course_id).reduce((m, u) => Math.max(m, u.display_order), 0);
    let order = start;
    const units = FIXED_SYLLABUS.flatMap((c, i) =>
      c.units.map((name) => ({ unit_id: newId("unit"), chapter_id: chapters[i]!.chapter_id, name, display_order: ++order })),
    );
    return { chapters, units };
  };

  return {
    async parseSyllabus(course, kind, _text, ctx) {
      const warnings = ["[mock] 붙여넣은 텍스트를 해석하지 않고 고정 예시(금융공학)를 돌려줬습니다"];
      if (kind === "PSEUDO_SYLLABUS") warnings.push("가상 실라버스(짭라버스)에서 만든 학습범위입니다. 실제 강의계획서와 다를 수 있습니다");
      return { ...fixedSyllabus(course, ctx), warnings };
    },

    async readSyllabus(course, _input, ctx) {
      return { ...fixedSyllabus(course, ctx), warnings: ["[mock] 올린 파일과 텍스트를 읽지 않고 고정 예시(금융공학)를 돌려줬습니다"] };
    },

    async parseProblemList(course, _text, ctx) {
      const units = unitsOfCourse(ctx, course.course_id);
      if (units.length === 0) {
        return { problemSets: [], questions: [], warnings: ["연결할 학습범위가 없습니다. 실라버스(또는 짭라버스) 텍스트를 먼저 제출하세요"] };
      }
      const problemSet = {
        problem_set_id: newId("ps"),
        course_id: course.course_id,
        label: FIXED_PROBLEM_LIST.label,
        question_range_raw: FIXED_PROBLEM_LIST.range,
      };
      // 고정 예시: 마지막 문항은 앞 두 단원, 나머지는 첫 단원에 연결
      const questions = FIXED_PROBLEM_LIST.questions.map((label, i, all) => ({
        question_id: newId("q"),
        problem_set_id: problemSet.problem_set_id,
        label,
        unit_ids: i === all.length - 1 ? units.slice(0, 2).map((u) => u.unit_id) : [units[0]!.unit_id],
      }));
      return {
        problemSets: [problemSet],
        questions,
        warnings: ["[mock] 붙여넣은 텍스트를 해석하지 않고 고정 예시(2025년 기출 3–5번)를 돌려줬습니다"],
      };
    },

    // TODO(LLM 파트): 학습 강도(options.intensity, #113)를 아직 쓰지 않음 — 강도별 생성 정책은 #114
    async buildInitialTasks(ctx) {
      const tasks: Task[] = [];
      const metas: TaskBlockMeta[] = [];
      const push = (t: Task, m: TaskBlockMeta) => (tasks.push(t), metas.push(m));

      for (const course of ctx.courses) {
        const units = unitsOfCourse(ctx, course.course_id);
        const learnByUnit = new Map<string, Task>();

        // 단원마다 학습 1회독 (CORE)
        for (const u of units) {
          const t = makeTask(course, "LEARN", "CORE", [{ kind: "UNIT", id: u.unit_id }]);
          learnByUnit.set(u.unit_id, t);
          push(t, meta(t, MOCK_MINUTES.LEARN, `${u.name} — 교안 정독, 예제 풀이`, "단원별 첫 학습"));
        }

        // 자료마다 첫 인출 (CORE). 문항이 연결된 단원의 학습이 선행
        for (const ps of ctx.problemSets.filter((p) => p.course_id === course.course_id)) {
          const qs = ctx.questions.filter((q) => q.problem_set_id === ps.problem_set_id);
          if (qs.length === 0) continue;
          const required = [...new Set(qs.flatMap((q) => q.unit_ids))];
          const t = makeTask(course, "RECALL", "CORE", qs.map((q) => ({ kind: "QUESTION" as const, id: q.question_id })), { required_unit_ids: required });
          push(t, meta(t, MOCK_MINUTES.RECALL_PER_QUESTION * qs.length, `${ps.label} ${qs.map((q) => q.label).join("·")}번 풀이`, "기보유 문제로 첫 인출"));
        }

        // 챕터마다 복습 (EXTRA). 그 챕터 첫 단원의 학습을 복습 기준으로
        for (const ch of ctx.chapters.filter((c) => c.course_id === course.course_id)) {
          const chUnits = units.filter((u) => u.chapter_id === ch.chapter_id);
          if (chUnits.length === 0) continue;
          const anchor = learnByUnit.get(chUnits[0]!.unit_id)!;
          const t = makeTask(course, "REVIEW", "EXTRA", chUnits.map((u) => ({ kind: "UNIT" as const, id: u.unit_id })), {
            required_unit_ids: chUnits.map((u) => u.unit_id),
            review_anchor_task_id: anchor.task_id,
          });
          push(t, meta(t, MOCK_MINUTES.REVIEW, `${ch.name} 요약 정리·재학습`, "챕터 단위 복습"));
        }
      }
      return { tasks, meta: metas } satisfies BuildTasksResult;
    },

    async buildExtraTasks(ctx, existing, userRequest) {
      // 고정 예시: 첫 과목의 첫 단원을 한 차수 더 인출 연습 (요청 내용은 지침에만 남김)
      const course = ctx.courses[0];
      const unit = course ? unitsOfCourse(ctx, course.course_id)[0] : undefined;
      if (!course || !unit) return { tasks: [], meta: [] };
      const sameSeries = existing.filter(
        (t) => t.activity === "RECALL" && t.items.length === 1 && t.items[0]!.scope_ref.kind === "UNIT" && t.items[0]!.scope_ref.id === unit.unit_id,
      );
      const series_id = sameSeries[0]?.series_id ?? newId("series");
      const round_no = Math.max(0, ...sameSeries.map((t) => t.round_no)) + 1;
      const t = makeTask(course, "RECALL", "EXTRA", [{ kind: "UNIT", id: unit.unit_id }], { series_id, round_no, required_unit_ids: [unit.unit_id] });
      return {
        tasks: [t],
        meta: [meta(t, 30, `${unit.name} 추가 인출 연습 (요청: ${userRequest.trim().slice(0, 100)})`, "사용자 추가 요청")],
      };
    },
  };
}
