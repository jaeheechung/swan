/**
 * #110의 API 없는 최초 과업 정책 미리보기. 앱의 기본 에이전트는 교체하지 않는다.
 * 구현 가정: #108·#105의 발의자 초안을 실행 가능한 형태로 검토한다.
 * #91 귀속 저장 및 분할 학습의 완료 판정이 합의되기 전에는 저장·배치에 연결하지 않는다.
 */
import { randomUUID } from "node:crypto";
import { Chapter, Course, Id, ProblemSet, QuestionItem, StudyUnit, type Task, validatePlanData } from "@swan/contracts";
import { z } from "zod";
import type { BuildTasksResult, PlanContext, TaskBlockMeta } from "./types";
import { AgentInputError, checkTasks } from "./validated";

export const INITIAL_TASK_POLICY = Object.freeze({
  questionCount: 2,
  reviewCount: 1,
  maxReviewCount: 3,
  targetMinMinutes: 30,
  maxMinutes: 60,
});

// 30분은 목표이며, 작은 범위를 억지로 늘리지 않는다. 60분 초과는 재분할이 필요하다.
const Minutes = z.number().int().positive().max(INITIAL_TASK_POLICY.maxMinutes);
const LearningPart = z.object({ instruction_text: z.string().trim().min(1), estimated_minutes: Minutes }).strict();

/** agent 내부의 정규화된 구성 의견. 공통 Task/StudyUnit 또는 API·DB 입력 계약이 아니다. */
export const InitialTaskPreferences = z.object({
  units: z.array(z.object({
    unit_id: Id,
    // 구현 가정: 첫 인출 문항 수는 양의 정수. 0으로 첫 인출을 끄는 옵션은 아직 없다.
    question_count: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    // 기본 복습은 반드시 제안한다. 시간 부족에 따른 보류는 스케줄러에서 별도로 결정한다.
    review_count: z.number().int().min(1).max(INITIAL_TASK_POLICY.maxReviewCount).optional(),
    learning_parts: z.array(LearningPart).min(1).optional(),
  }).strict()).default([]),
  // 이름에 '기출'이 있는지만으로 한 회분 모드를 추측하지 않는다.
  whole_exam_set_ids: z.array(Id).default([]),
  question_minutes: z.array(z.object({ question_id: Id, estimated_minutes: Minutes }).strict()).default([]),
}).strict();
export type InitialTaskPreferences = z.output<typeof InitialTaskPreferences>;
export type InitialTaskPreferencesInput = z.input<typeof InitialTaskPreferences>;

const Context = z.object({
  courses: z.array(Course), chapters: z.array(Chapter), units: z.array(StudyUnit),
  problemSets: z.array(ProblemSet), questions: z.array(QuestionItem),
}).strict();

export type PolicyGroup =
  | { task_id: string; kind: "LEARN" | "UNIT_RECALL" | "REVIEW"; unit_id: string }
  | { task_id: string; kind: "EXAM"; problem_set_id: string };

export interface PolicyDiagnostic {
  code: "NO_QUESTIONS" | "QUESTION_SHORTAGE" | "UNSELECTED_QUESTIONS" | "BASELINE_SELECTION" | "EMPTY_EXAM";
  scope_id: string;
  message: string;
  question_ids?: string[];
}

export interface InitialTaskPreview {
  // 공통 결과를 한 단계 감싸, 이 미리보기를 앱 에이전트의 반환값으로 바로 연결하지 않는다.
  plan: BuildTasksResult;
  groups: PolicyGroup[];
  diagnostics: PolicyDiagnostic[];
  user_request: string;
  preferences: InitialTaskPreferences;
}

export interface InitialTaskPreviewRequest {
  user_request?: string;
  preferences?: InitialTaskPreferencesInput;
}

export interface InitialTaskPreviewOptions {
  newId?: (prefix: string) => string;
  /** TODO(LLM 파트): 실제 LLM이 요청을 구조화할 연결점. 키워드 규칙으로 이해한 척하지 않는다. */
  interpretRequest?: (context: PlanContext, request: string) => Promise<unknown>;
}

function parse<T>(schema: z.ZodType<T>, value: unknown, name: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new AgentInputError(`${name}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(" / ")}`);
  return parsed.data;
}

function unique(values: string[], name: string) {
  if (new Set(values).size !== values.length) throw new AgentInputError(`${name}에 중복이 있습니다`);
}

function validateContext(raw: PlanContext): PlanContext {
  const ctx = parse(Context, raw, "학습 자료");
  const issues = validatePlanData({ ...ctx, tasks: [] });
  if (issues.length) throw new AgentInputError(issues.map((i) => i.message).join(" / "));
  for (const q of ctx.questions) unique(q.unit_ids, `문항 ${q.label}의 관련 단원`);
  for (const course of ctx.courses) {
    const chapterIds = new Set(ctx.chapters.filter((c) => c.course_id === course.course_id).map((c) => c.chapter_id));
    const units = ctx.units.filter((u) => chapterIds.has(u.chapter_id));
    if (!units.length) throw new AgentInputError(`${course.name}의 학습범위가 없습니다`);
    // 구현 가정: '마지막 관련 중단원' 판정에는 과목 안에서 유일한 순서가 필요하다.
    unique(units.map((u) => String(u.display_order)), `${course.name}의 중단원 순서`);
  }
  return ctx;
}

function validatePreferences(ctx: PlanContext, raw: unknown): InitialTaskPreferences {
  const prefs = parse(InitialTaskPreferences, raw, "과업 구성 의견");
  unique(prefs.units.map((u) => u.unit_id), "단원 설정");
  unique(prefs.whole_exam_set_ids, "기출 자료 설정");
  unique(prefs.question_minutes.map((q) => q.question_id), "문항 예상시간");
  const requireIds = (requested: string[], known: string[], name: string) => {
    const ids = new Set(known);
    if (requested.some((id) => !ids.has(id))) throw new AgentInputError(`${name}에 존재하지 않는 참조가 있습니다`);
  };
  requireIds(prefs.units.map((u) => u.unit_id), ctx.units.map((u) => u.unit_id), "단원 설정");
  requireIds(prefs.whole_exam_set_ids, ctx.problemSets.map((p) => p.problem_set_id), "기출 자료 설정");
  requireIds(prefs.question_minutes.map((q) => q.question_id), ctx.questions.map((q) => q.question_id), "문항 예상시간");
  return prefs;
}

/** 문항을 버리거나 시간을 잘라내지 않고, 기존 순서를 유지하면서 60분 이내로 묶는다. */
function packQuestions(questions: QuestionItem[], minutes: (q: QuestionItem) => number): QuestionItem[][] {
  const chunks: QuestionItem[][] = [];
  for (const q of questions) {
    const last = chunks.at(-1);
    if (!last || last.reduce((sum, item) => sum + minutes(item), 0) + minutes(q) > INITIAL_TASK_POLICY.maxMinutes) chunks.push([q]);
    else last.push(q);
  }
  // 가능하면 60+20보다 40+40처럼 구성한다. 문항 자체를 쪼개거나 시간을 부풀리지 않는다.
  const last = chunks.at(-1);
  const previous = chunks.at(-2);
  if (last && previous) {
    while (last.reduce((sum, q) => sum + minutes(q), 0) < INITIAL_TASK_POLICY.targetMinMinutes && previous.length > 1) {
      const q = previous.at(-1)!;
      const previousLeft = previous.slice(0, -1).reduce((sum, item) => sum + minutes(item), 0);
      const next = last.reduce((sum, item) => sum + minutes(item), 0) + minutes(q);
      if (previousLeft < INITIAL_TASK_POLICY.targetMinMinutes || next > INITIAL_TASK_POLICY.maxMinutes) break;
      previous.pop();
      last.unshift(q);
    }
  }
  return chunks;
}

/** API·DB·스케줄러 없이 검증된 자료와 구성 의견만으로 최초 과업 초안을 만든다. */
export function createInitialTaskPreviewer(options: InitialTaskPreviewOptions = {}) {
  const newId = options.newId ?? ((prefix: string) => `${prefix}_${randomUUID()}`);
  return {
    async preview(rawContext: PlanContext, input: InitialTaskPreviewRequest = {}): Promise<InitialTaskPreview> {
      const ctx = validateContext(rawContext);
      const request = parse(z.object({
        user_request: z.string().trim().default(""),
        preferences: InitialTaskPreferences.optional(),
      }).strict(), input, "최초 계획 요청");
      if (request.user_request && request.preferences !== undefined) {
        throw new AgentInputError("자연어 요청과 직접 구성 의견 중 하나만 전달하세요 (우선순위 미정)");
      }
      if (request.user_request && !options.interpretRequest) {
        throw new AgentInputError("자연어 요청 해석기가 아직 연결되지 않았습니다. 요청을 무시한 계획은 만들지 않습니다");
      }
      const resolved = request.user_request
        ? await options.interpretRequest!(structuredClone(ctx), request.user_request)
        : request.preferences ?? {};
      const prefs = validatePreferences(ctx, resolved);
      const tasks: Task[] = [];
      const meta: TaskBlockMeta[] = [];
      const groups: PolicyGroup[] = [];
      const diagnostics: PolicyDiagnostic[] = [];
      const unitPrefs = new Map(prefs.units.map((u) => [u.unit_id, u]));
      const minuteOverrides = new Map(prefs.question_minutes.map((q) => [q.question_id, q.estimated_minutes]));
      // 구현 가정(mock 기준 추정): 학습 60분, 문항당 20분, 복습 30분. 내용 기반 추정은 추후 연결.
      const questionMinutes = (q: QuestionItem) => minuteOverrides.get(q.question_id) ?? 20;
      const unitMap = new Map(ctx.units.map((u) => [u.unit_id, u]));
      const setMap = new Map(ctx.problemSets.map((p) => [p.problem_set_id, p]));
      const ownerOf = (q: QuestionItem) => q.unit_ids.reduce((last, id) =>
        unitMap.get(id)!.display_order > unitMap.get(last)!.display_order ? id : last,
      q.unit_ids[0]!);
      const questionText = (qs: QuestionItem[]) => qs.map((q) => `${setMap.get(q.problem_set_id)!.label} ${q.label}번`).join(" · ");

      const add = (courseId: string, activity: Task["activity"], tier: Task["tier"],
        scopes: Task["items"][number]["scope_ref"][], prerequisites: string[], instruction: string,
        minutes: number, rationale: string, round = 1, series = newId("series"), anchor: string | null = null) => {
        const task_id = newId("task");
        const task: Task = {
          task_id, series_id: series, course_id: courseId, activity, round_no: round, tier,
          required_unit_ids: [...new Set(prerequisites)], review_anchor_task_id: anchor,
          remaining_percent: 100, resume_note: null,
          items: scopes.map((scope_ref, order) => ({ item_id: newId("item"), task_id, scope_ref, order })),
        };
        tasks.push(task);
        meta.push({ task_id, estimated_minutes: minutes, instruction_text: instruction, rationale });
        return task;
      };

      for (const course of ctx.courses) {
        const chapterIds = new Set(ctx.chapters.filter((c) => c.course_id === course.course_id).map((c) => c.chapter_id));
        const units = ctx.units.filter((u) => chapterIds.has(u.chapter_id)).sort((a, b) => a.display_order - b.display_order);
        const courseQuestions = ctx.questions.filter((q) => setMap.get(q.problem_set_id)!.course_id === course.course_id);
        const lastLearn = new Map<string, string>();
        const wholeExamIds = new Set(prefs.whole_exam_set_ids);

        for (const unit of units) {
          const parts = unitPrefs.get(unit.unit_id)?.learning_parts ?? [{ instruction_text: `${unit.name} — 개념과 예제 학습`, estimated_minutes: 60 }];
          for (const part of parts) {
            const t = add(course.course_id, "LEARN", "CORE", [{ kind: "UNIT", id: unit.unit_id }], [],
              part.instruction_text, part.estimated_minutes, "시험범위의 중단원을 빠짐없이 학습하기 위한 과업입니다.");
            groups.push({ task_id: t.task_id, kind: "LEARN", unit_id: unit.unit_id });
            lastLearn.set(unit.unit_id, t.task_id);
          }
        }

        for (const unit of units) {
          const pref = unitPrefs.get(unit.unit_id);
          // TODO(LLM 파트): 문항 본문이 없는 현재 계약에서는 교육적 대표성을 판단할 수 없다.
          // 구현 가정: 입력 순서로 선택하며, 다중 단원 문항은 마지막 단원에서만 선택한다.
          const candidates = courseQuestions.filter((q) => !wholeExamIds.has(q.problem_set_id) && ownerOf(q) === unit.unit_id);
          const wanted = pref?.question_count ?? INITIAL_TASK_POLICY.questionCount;
          const selected = candidates.slice(0, wanted);
          if (!selected.length) diagnostics.push({ code: "NO_QUESTIONS", scope_id: unit.unit_id, message: `${unit.name}: 단원별 연습용 문제가 없어 첫 인출을 생략합니다 (전체 기출은 별도 풀이). 필요하면 외부 AI 생성 문제를 가져올 수 있습니다.` });
          else if (selected.length < wanted) diagnostics.push({ code: "QUESTION_SHORTAGE", scope_id: unit.unit_id, message: `${unit.name}: 요청 ${wanted}문항 중 ${selected.length}문항만 있습니다.` });
          if (candidates.length > selected.length) {
            diagnostics.push({ code: "BASELINE_SELECTION", scope_id: unit.unit_id, message: `${unit.name}: 대표성 평가 전이므로 입력 순서대로 ${selected.length}문항을 선택했습니다.` });
            diagnostics.push({ code: "UNSELECTED_QUESTIONS", scope_id: unit.unit_id, message: `${unit.name}: 다음 문항은 단원별 첫 인출에서 선택하지 않았습니다. 완료 처리가 아닙니다.`, question_ids: candidates.slice(wanted).map((q) => q.question_id) });
          }
          for (const chunk of packQuestions(selected, questionMinutes)) {
            const t = add(course.course_id, "RECALL", "CORE", chunk.map((q) => ({ kind: "QUESTION", id: q.question_id })),
              chunk.flatMap((q) => q.unit_ids), `${questionText(chunk)} 풀이`, chunk.reduce((sum, q) => sum + questionMinutes(q), 0),
              "관련 단원들을 학습한 뒤 선택된 기존 문제로 인출 연습을 합니다.");
            groups.push({ task_id: t.task_id, kind: "UNIT_RECALL", unit_id: unit.unit_id });
          }
          const series = newId("series");
          for (let round = 1; round <= (pref?.review_count ?? INITIAL_TASK_POLICY.reviewCount); round++) {
            const t = add(course.course_id, "REVIEW", "EXTRA", [{ kind: "UNIT", id: unit.unit_id }], [unit.unit_id],
              `${unit.name} — 핵심 개념 요약·재학습 (${round}차 복습)`, 30,
              round === 1 ? "기본 복습 1회입니다. 가용시간에 따라 배치가 보류될 수 있습니다." : "구성 의견에서 요청한 추가 복습입니다.",
              round, series, lastLearn.get(unit.unit_id)!);
            groups.push({ task_id: t.task_id, kind: "REVIEW", unit_id: unit.unit_id });
          }
        }

        for (const setId of prefs.whole_exam_set_ids.filter((id) => setMap.get(id)!.course_id === course.course_id)) {
          const qs = courseQuestions.filter((q) => q.problem_set_id === setId);
          if (!qs.length) diagnostics.push({ code: "EMPTY_EXAM", scope_id: setId, message: "기출 한 회분으로 지정했지만 등록된 문항이 없습니다." });
          const chunks = packQuestions(qs, questionMinutes);
          chunks.forEach((chunk, index) => {
            const t = add(course.course_id, "RECALL", "CORE", chunk.map((q) => ({ kind: "QUESTION", id: q.question_id })),
              units.map((u) => u.unit_id), `${setMap.get(setId)!.label} 한 회분 풀이 ${index + 1}/${chunks.length}: ${questionText(chunk)}`,
              chunk.reduce((sum, q) => sum + questionMinutes(q), 0), "제공된 시험범위 전체를 학습한 뒤 기출 한 회분을 별도로 풉니다. 단원별 인출과 중복하지 않습니다.");
            groups.push({ task_id: t.task_id, kind: "EXAM", problem_set_id: setId });
          });
        }
      }

      // 공통 스키마·참조·중복·새 과업 상태·과업별 보조값 일대일 검증을 재사용한다.
      const plan = checkTasks("buildInitialTasks", ctx, [], { tasks, meta });
      return { plan, groups, diagnostics, user_request: request.user_request, preferences: prefs };
    },
  };
}
