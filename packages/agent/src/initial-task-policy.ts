/**
 * #110의 API 없는 최초 과업 정책 미리보기. 앱의 기본 에이전트는 교체하지 않는다.
 * 구현 가정: 사용자가 확정한 3단계 정책(학습 → 기출문제풀이 → 복습)을 실행 가능한 형태로 검토한다 (#108·#105).
 * #91 귀속 저장 및 분할 학습의 완료 판정이 합의되기 전에는 저장·배치에 연결하지 않는다.
 */
import { randomUUID } from "node:crypto";
import { Chapter, Course, Id, ProblemSet, QuestionItem, StudyUnit, type Task, validatePlanData } from "@swan/contracts";
import { z } from "zod";
import { type BuildTasksResult, DEFAULT_STUDY_INTENSITY, type PlanContext, StudyIntensity, type TaskBlockMeta, UnitWorkload } from "./types";
import { AgentInputError, checkTasks } from "./validated";

export const INITIAL_TASK_POLICY = Object.freeze({
  // 구현 가정(설계 정리 D3, #108 팀 확정 전): 복습 기본 2회(1차·2차) — 스케줄러가 과목마다 1·2차 자리를 예약하는
  // 설계(packages/scheduler/DESIGN.md §4)와 맞춤. 요청 시 기본 포함 최대 3회.
  reviewCount: 2,
  maxReviewCount: 3,
  targetMinMinutes: 30,
  maxMinutes: 60,
  // 구현 가정(#90): 최초 과업의 예상시간은 10분 단위. 재계획 때 잔여분 올림은 스케줄러 담당.
  minuteStep: 10,
  // 구현 가정(#227 선택지 C — 팀 결정 대기, #132·#184): 중단원 학습 기준 시간은 과목 중요도로 정한다(낮음 30 · 보통 40 · 높음 50분).
  // 분량 근거가 있으면 학습 = 기준 × (단원 주 수 ÷ 과목 평균 주 수), 20~180분. 없으면 기준 그대로.
  // 복습 = 학습의 1/2, 20~60분. 예전(#184)에는 중요도와 관계없이 기준 60분이었다.
  learnMinutesByPriority: Object.freeze({ LOW: 30, NORMAL: 40, HIGH: 50 } as const),
  questionMinutes: 20,
  learnMinMinutes: 20,
  learnMaxMinutes: 180,
  reviewRatio: 0.5,
  reviewMinMinutes: 20,
});

/**
 * 사용자에게 보이는 학습 종류 세 가지와 기존 공통 Activity의 대응. 공통 enum은 바꾸지 않는다.
 * 기출문제풀이는 문항(QUESTION)을 범위로 하는 RECALL 과업으로 표현한다.
 */
export const POLICY_KIND_ACTIVITY = Object.freeze({ LEARN: "LEARN", EXAM: "RECALL", REVIEW: "REVIEW" } as const);
export type PolicyKind = keyof typeof POLICY_KIND_ACTIVITY;

/**
 * 학습 강도별 중단원당 기본 복습 횟수 (#109·#114). 학습·기출문제풀이는 강도와 관계없이 같다.
 * 구현 가정(설계 정리 D3, #108·#109 팀 확정 전): 핵심 위주 1 · 기본 2 · 반복 강화 3. 기본값(STANDARD)에서 중단원마다
 *   1차·2차 복습이 생겨 스케줄러의 2차 복습 확보 단계가 비지 않음. 강도 값은 앱 요청과 같은 `StudyIntensity`(types.ts, #155).
 */
export const INTENSITY_REVIEW_COUNT = Object.freeze({ FOCUSED: 1, STANDARD: 2, REINFORCED: 3 } as const satisfies Record<StudyIntensity, number>);

// 30분은 목표이며, 작은 범위를 억지로 늘리지 않는다. 60분 초과는 재분할이 필요하다.
// 10분 단위가 아닌 값은 조용히 올리거나 내리지 않고 거부한다. 문항·학습 부분이 10분 단위면 묶음 합계도 10분 단위다.
const Minutes = z.number().int().positive().max(INITIAL_TASK_POLICY.maxMinutes)
  .multipleOf(INITIAL_TASK_POLICY.minuteStep, `예상시간은 ${INITIAL_TASK_POLICY.minuteStep}분 단위여야 합니다`);
const LearningPart = z.object({ instruction_text: z.string().trim().min(1), estimated_minutes: Minutes }).strict();

/** agent 내부의 정규화된 구성 의견. 공통 Task/StudyUnit 또는 API·DB 입력 계약이 아니다. */
export const InitialTaskPreferences = z.object({
  units: z.array(z.object({
    unit_id: Id,
    // 기본 복습은 반드시 제안한다. 시간 부족에 따른 보류는 스케줄러에서 별도로 결정한다.
    review_count: z.number().int().min(1).max(INITIAL_TASK_POLICY.maxReviewCount).optional(),
    learning_parts: z.array(LearningPart).min(1).optional(),
  }).strict()).default([]),
  // 기출로 지정한 문제 자료만 기출문제풀이 과업이 된다. 자료 이름('기출')으로 추측하지 않는다.
  // 지정하지 않은 자료는 단원 연습문제로 보고, 관련 중단원의 1차 복습 지침에 활용한다.
  // TODO(LLM 파트): 공통 계약에 자료 종류가 없어 현재는 요청 해석 결과로만 받는다. 저장 방식은 #91·#108에서 합의.
  exam_set_ids: z.array(Id).default([]),
  question_minutes: z.array(z.object({ question_id: Id, estimated_minutes: Minutes }).strict()).default([]),
  // #184: 실라버스에 적힌 중단원별 주 수. 시간이 아니라 원문의 사실이며, 예상시간은 아래 정책이 비율로 계산한다.
  unit_workloads: z.array(UnitWorkload).default([]),
}).strict();
export type InitialTaskPreferences = z.output<typeof InitialTaskPreferences>;
export type InitialTaskPreferencesInput = z.input<typeof InitialTaskPreferences>;

const Context = z.object({
  courses: z.array(Course), chapters: z.array(Chapter), units: z.array(StudyUnit),
  problemSets: z.array(ProblemSet), questions: z.array(QuestionItem),
}).strict();

export type PolicyGroup =
  | { task_id: string; kind: "LEARN" | "REVIEW"; unit_id: string }
  | { task_id: string; kind: "EXAM"; problem_set_id: string };

export interface PolicyDiagnostic {
  code: "NO_EXAM" | "EMPTY_PROBLEM_SET" | "UNITS_WITHOUT_QUESTIONS" | "PRACTICE_IN_REVIEW" | "NO_WORKLOAD";
  scope_id: string;
  message: string;
  question_ids?: string[];
  unit_ids?: string[];
}

export interface InitialTaskPreview {
  // 공통 결과를 한 단계 감싸, 이 미리보기를 앱 에이전트의 반환값으로 바로 연결하지 않는다.
  plan: BuildTasksResult;
  groups: PolicyGroup[];
  diagnostics: PolicyDiagnostic[];
  user_request: string;
  preferences: InitialTaskPreferences;
  intensity: StudyIntensity;
}

export interface InitialTaskPreviewRequest {
  user_request?: string;
  preferences?: InitialTaskPreferencesInput;
  /** 생략하면 STANDARD. 단원별 review_count 설정이 있으면 그 단원은 설정을 따른다. */
  intensity?: StudyIntensity;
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
    // 구현 가정: 학습 순서를 정하려면 과목 안에서 중단원 순서가 유일해야 한다.
    unique(units.map((u) => String(u.display_order)), `${course.name}의 중단원 순서`);
  }
  return ctx;
}

function validatePreferences(ctx: PlanContext, raw: unknown): InitialTaskPreferences {
  const prefs = parse(InitialTaskPreferences, raw, "과업 구성 의견");
  unique(prefs.units.map((u) => u.unit_id), "단원 설정");
  unique(prefs.exam_set_ids, "기출 자료 지정");
  unique(prefs.question_minutes.map((q) => q.question_id), "문항 예상시간");
  unique(prefs.unit_workloads.map((w) => w.unit_id), "단원 분량 근거");
  const requireIds = (requested: string[], known: string[], name: string) => {
    const ids = new Set(known);
    if (requested.some((id) => !ids.has(id))) throw new AgentInputError(`${name}에 존재하지 않는 참조가 있습니다`);
  };
  requireIds(prefs.units.map((u) => u.unit_id), ctx.units.map((u) => u.unit_id), "단원 설정");
  requireIds(prefs.exam_set_ids, ctx.problemSets.map((p) => p.problem_set_id), "기출 자료 지정");
  requireIds(prefs.question_minutes.map((q) => q.question_id), ctx.questions.map((q) => q.question_id), "문항 예상시간");
  requireIds(prefs.unit_workloads.map((w) => w.unit_id), ctx.units.map((u) => u.unit_id), "단원 분량 근거");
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

/**
 * API·DB·스케줄러 없이 검증된 자료와 구성 의견만으로 최초 과업 초안을 만든다.
 * 과목마다: ① 모든 중단원 첫 학습 → ② 기출문제풀이(자료가 있을 때) → ③ 중단원별 복습.
 */
export function createInitialTaskPreviewer(options: InitialTaskPreviewOptions = {}) {
  const newId = options.newId ?? ((prefix: string) => `${prefix}_${randomUUID()}`);
  return {
    async preview(rawContext: PlanContext, input: InitialTaskPreviewRequest = {}): Promise<InitialTaskPreview> {
      const ctx = validateContext(rawContext);
      const request = parse(z.object({
        user_request: z.string().trim().default(""),
        preferences: InitialTaskPreferences.optional(),
        intensity: StudyIntensity.default(DEFAULT_STUDY_INTENSITY),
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
      // 구현 가정(mock 기준 추정): 근거가 없으면 학습 60분, 문항당 20분, 복습 30분. 근거가 있으면 아래 단원별 계산(#184).
      const questionMinutes = (q: QuestionItem) => minuteOverrides.get(q.question_id) ?? INITIAL_TASK_POLICY.questionMinutes;
      const weeksOf = new Map(prefs.unit_workloads.map((w) => [w.unit_id, w.weeks]));
      const setMap = new Map(ctx.problemSets.map((p) => [p.problem_set_id, p]));
      const examSetIds = new Set(prefs.exam_set_ids);
      // 문항 번호("3"·"5(a)"·"3장 2")에만 "번"을 붙인다. 직접 입력한 기출 조각("전체"·"1/2", #228)은 번호가 아니라 지침에서 뺀다
      const isQuestionNumber = (label: string) => /^\d+(\([a-z0-9]+\)|[a-z])?$|\s\d+$/i.test(label);
      const questionText = (qs: QuestionItem[]) => qs.filter((q) => isQuestionNumber(q.label)).map((q) => `${q.label}번`).join(", ");
      const reviewCountOf = (unitId: string) => unitPrefs.get(unitId)?.review_count ?? INTENSITY_REVIEW_COUNT[request.intensity];

      const add = (courseId: string, kind: PolicyKind, tier: Task["tier"],
        scopes: Task["items"][number]["scope_ref"][], prerequisites: string[], instruction: string,
        minutes: number, rationale: string, round = 1, series = newId("series"), anchor: string | null = null) => {
        const task_id = newId("task");
        const task: Task = {
          task_id, series_id: series, course_id: courseId, activity: POLICY_KIND_ACTIVITY[kind], round_no: round, tier,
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
        const allUnitIds = units.map((u) => u.unit_id);
        const lastLearn = new Map<string, string>();

        // #184·#227 단원별 시간: 과목 중요도로 정한 기준 시간에, 강의에서 다룬 주 수의 비율을 곱한다. 근거가 없는 단원은 기준 시간 그대로.
        const P = INITIAL_TASK_POLICY;
        const baseLearn = P.learnMinutesByPriority[course.priority_level];
        const known = units.map((u) => weeksOf.get(u.unit_id)).filter((w): w is number => w !== undefined);
        const avgWeeks = known.length ? known.reduce((a, b) => a + b, 0) / known.length : undefined;
        const round10 = (m: number) => Math.round(m / P.minuteStep) * P.minuteStep;
        const learnMinutesOf = (unitId: string) => {
          const w = weeksOf.get(unitId);
          if (w === undefined || avgWeeks === undefined) return baseLearn;
          return Math.min(P.learnMaxMinutes, Math.max(P.learnMinMinutes, round10(baseLearn * (w / avgWeeks))));
        };
        const reviewMinutesOf = (unitId: string) => Math.min(P.maxMinutes, Math.max(P.reviewMinMinutes, round10(learnMinutesOf(unitId) * P.reviewRatio)));
        const baseReview = Math.min(P.maxMinutes, Math.max(P.reviewMinMinutes, round10(baseLearn * P.reviewRatio)));
        const priorityLabel = { HIGH: "높음", NORMAL: "보통", LOW: "낮음" }[course.priority_level];
        const missing = units.filter((u) => !weeksOf.has(u.unit_id));
        if (missing.length) {
          diagnostics.push({ code: "NO_WORKLOAD", scope_id: course.course_id, unit_ids: missing.map((u) => u.unit_id),
            message: known.length
              ? `${course.name}: 다음 중단원은 강의계획서에 분량 정보가 없어 중요도(${priorityLabel}) 기준 시간(학습 ${baseLearn}분·복습 ${baseReview}분)으로 잡았습니다 — ${missing.map((u) => u.name).join(", ")}`
              : `${course.name}: 분량 정보가 없어 모든 중단원을 중요도(${priorityLabel}) 기준 시간(학습 ${baseLearn}분·복습 ${baseReview}분)으로 잡았습니다.` });
        }
        /** 60분을 넘는 학습은 10분 단위로 고르게 나눈다 (예: 90분 → 50+40분) */
        const splitMinutes = (total: number) => {
          const n = Math.ceil(total / P.maxMinutes);
          const slots = total / P.minuteStep;
          return Array.from({ length: n }, (_, i) => (Math.floor(slots / n) + (i < slots % n ? 1 : 0)) * P.minuteStep);
        };
        const learnRationale = (unitId: string, minutes: number) => {
          const w = weeksOf.get(unitId);
          if (w === undefined || avgWeeks === undefined) return `시험범위의 모든 중단원을 먼저 한 번씩 학습합니다. 과목 중요도(${priorityLabel}) 기준 ${minutes}분으로 잡았습니다.`;
          const avg = Math.round(avgWeeks * 10) / 10;
          return `시험범위의 모든 중단원을 먼저 한 번씩 학습합니다. 강의에서 ${w}주 다룬 단원이라 ${minutes}분으로 잡았습니다(과목 평균 ${avg}주 = 중요도 ${priorityLabel} 기준 ${baseLearn}분).`;
        };

        // ① 학습: 시험범위의 모든 중단원. 기출·복습은 이 과목의 모든 중단원을 선행조건으로 갖는다.
        for (const unit of units) {
          const total = learnMinutesOf(unit.unit_id);
          const pieces = splitMinutes(total);
          const parts = unitPrefs.get(unit.unit_id)?.learning_parts ?? pieces.map((minutes, i) => ({
            instruction_text: `${unit.name} — 개념과 예제 학습${pieces.length > 1 ? ` (${i + 1}/${pieces.length})` : ""}`,
            estimated_minutes: minutes,
          }));
          for (const part of parts) {
            const t = add(course.course_id, "LEARN", "CORE", [{ kind: "UNIT", id: unit.unit_id }], [],
              part.instruction_text, part.estimated_minutes, learnRationale(unit.unit_id, total));
            groups.push({ task_id: t.task_id, kind: "LEARN", unit_id: unit.unit_id });
            lastLearn.set(unit.unit_id, t.task_id);
          }
        }

        // ② 기출문제풀이: 자료마다 따로 묶는다. 서로 다른 자료의 문항을 한 과업에 섞지 않는다.
        const courseSets = ctx.problemSets.filter((p) => p.course_id === course.course_id);
        const practiceSets = courseSets.filter((p) => !examSetIds.has(p.problem_set_id));
        const usedQuestions: QuestionItem[] = [];
        for (const set of courseSets.filter((p) => examSetIds.has(p.problem_set_id))) {
          const qs = ctx.questions.filter((q) => q.problem_set_id === set.problem_set_id);
          if (!qs.length) {
            diagnostics.push({ code: "EMPTY_PROBLEM_SET", scope_id: set.problem_set_id, message: `${set.label}: 등록된 문항이 없어 풀이 과업을 만들지 않았습니다.` });
            continue;
          }
          usedQuestions.push(...qs);
          const chunks = packQuestions(qs, questionMinutes);
          chunks.forEach((chunk, index) => {
            const t = add(course.course_id, "EXAM", "CORE", chunk.map((q) => ({ kind: "QUESTION", id: q.question_id })),
              allUnitIds, `${set.label} 풀이${chunks.length > 1 ? ` ${index + 1}/${chunks.length}` : ""}${questionText(chunk) ? `: ${questionText(chunk)}` : ""}`,
              chunk.reduce((sum, q) => sum + questionMinutes(q), 0),
              "시험범위 전체의 첫 학습을 마친 뒤 기출문제를 풉니다.");
            groups.push({ task_id: t.task_id, kind: "EXAM", problem_set_id: set.problem_set_id });
          });
        }
        if (!usedQuestions.length) {
          diagnostics.push({ code: "NO_EXAM", scope_id: course.course_id, message: `${course.name}: 기출로 지정된 자료가 없어 전체 학습 뒤 바로 복습으로 넘어갑니다.` });
        } else {
          const covered = new Set(usedQuestions.flatMap((q) => q.unit_ids));
          const uncovered = units.filter((u) => !covered.has(u.unit_id));
          if (uncovered.length) diagnostics.push({ code: "UNITS_WITHOUT_QUESTIONS", scope_id: course.course_id, message: `${course.name}: 다음 중단원은 기출 문항이 없어 학습·복습으로만 다룹니다 — ${uncovered.map((u) => u.name).join(", ")}`, unit_ids: uncovered.map((u) => u.unit_id) });
        }

        // 연습문제: 문항이 관련된 모든 중단원의 1차 복습 지침에 넣는다. 과업 범위(items)에는 넣지 않는다.
        // 구현 가정: 1차 복습에만 붙인다. 문항 예상시간은 복습 30분에 더하지 않는다(#132에서 시간 근거 논의).
        const practiceByUnit = new Map<string, string[]>();
        for (const set of practiceSets) {
          const qs = ctx.questions.filter((q) => q.problem_set_id === set.problem_set_id);
          for (const unit of units) {
            const related = qs.filter((q) => q.unit_ids.includes(unit.unit_id));
            if (related.length) practiceByUnit.set(unit.unit_id, [...(practiceByUnit.get(unit.unit_id) ?? []), `${set.label} ${questionText(related)}`]);
          }
          if (qs.length) diagnostics.push({ code: "PRACTICE_IN_REVIEW", scope_id: set.problem_set_id, message: `${set.label}: 기출로 지정되지 않아 단원 연습문제로 보고 관련 중단원의 1차 복습 지침에 넣었습니다. 풀이 과업을 따로 만들지 않았습니다.`, question_ids: qs.map((q) => q.question_id) });
        }

        // ③ 복습: 중단원별. 차수 순서(1차 전체 → 2차 전체)로 만든다.
        // '전체 학습 후'는 required_unit_ids로, '기출 후'는 스케줄러(#139)가 RECALL 1회차 뒤에 배치해 보장한다.
        // 시험일까지 남은 시간에 따른 실제 배치·보류는 스케줄러가 결정한다.
        const series = new Map(units.map((u) => [u.unit_id, newId("series")]));
        // 복습 간격의 기준 과업: 1차는 그 중단원의 마지막 학습 조각, 2차부터는 바로 앞 차수의 복습 (#150의 2차 목표일 계산과 맞춤).
        const previousAnchor = new Map(lastLearn);
        const rounds = Math.max(...units.map((u) => reviewCountOf(u.unit_id)));
        for (let round = 1; round <= rounds; round++) {
          for (const unit of units) {
            if (round > reviewCountOf(unit.unit_id)) continue;
            const practice = round === 1 ? practiceByUnit.get(unit.unit_id) : undefined;
            const t = add(course.course_id, "REVIEW", "EXTRA", [{ kind: "UNIT", id: unit.unit_id }], allUnitIds,
              `${unit.name} — 핵심 개념 요약·재학습 (${round}차 복습)${practice ? ` · 연습문제: ${practice.join(" / ")}` : ""}`, reviewMinutesOf(unit.unit_id),
              round === 1 ? `${usedQuestions.length ? "전체 학습과 기출문제풀이" : "전체 학습"} 뒤 남은 시간에 하는 기본 복습입니다. 가용시간에 따라 보류될 수 있습니다.`
                : unitPrefs.get(unit.unit_id)?.review_count ? "구성 의견에서 요청한 추가 복습입니다."
                : round <= INTENSITY_REVIEW_COUNT.STANDARD ? "1차 복습 뒤 간격을 두고 다시 보는 기본 2차 복습입니다. 가용시간에 따라 보류될 수 있습니다."
                : "선택한 학습 강도(반복 강화)에 따른 추가 복습입니다.",
              round, series.get(unit.unit_id)!, previousAnchor.get(unit.unit_id)!);
            previousAnchor.set(unit.unit_id, t.task_id);
            groups.push({ task_id: t.task_id, kind: "REVIEW", unit_id: unit.unit_id });
          }
        }
      }

      // 공통 스키마·참조·중복·새 과업 상태·과업별 보조값 일대일 검증을 재사용한다.
      const plan = checkTasks("buildInitialTasks", ctx, [], { tasks, meta });
      return { plan, groups, diagnostics, user_request: request.user_request, preferences: prefs, intensity: request.intensity };
    },
  };
}
