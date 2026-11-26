/**
 * 에이전트 출력 검증 래퍼 — 어떤 구현체(mock이든 실제 LLM이든)의 출력도
 * zod 공통 스키마 + validatePlanData(참조·소속·중복)를 통과해야만 밖으로 나갑니다.
 * 실패하면 AgentOutputError를 던지고, 잘못된 결과는 저장·스케줄러로 넘어가지 않습니다.
 *
 * 구현 가정: 재시도·호출 횟수 상한은 아직 없음 (§11 LLM 운영 미정). TODO(LLM 파트)
 */
import {
  Chapter,
  type Course,
  type PlanData,
  ProblemSet,
  QuestionItem,
  StudyUnit,
  Task,
  validatePlanData,
  type ValidationIssue,
} from "@swan/contracts";
import { z } from "zod";
import {
  type BuildTasksResult,
  DEFAULT_STUDY_INTENSITY,
  type ParseProblemListResult,
  type ParseSyllabusResult,
  type PlanContext,
  StudyIntensity,
  type SwanAgent,
  TaskBlockMeta,
} from "./types";

export class AgentInputError extends Error {}

/** validatePlanData의 이슈 + 이 파일의 추가 검사(SCHEMA·META_MISMATCH·NOT_FRESH·WRONG_COURSE) */
export interface AgentIssue {
  code: ValidationIssue["code"] | "SCHEMA" | "META_MISMATCH" | "NOT_FRESH" | "WRONG_COURSE";
  message: string;
  id?: string;
}

export class AgentOutputError extends Error {
  constructor(
    public readonly step: "parseSyllabus" | "parseProblemList" | "buildInitialTasks" | "buildExtraTasks",
    public readonly issues: AgentIssue[],
  ) {
    super(`에이전트 출력 검증 실패(${step}): ${issues.map((i) => i.message).join(" / ")}`);
  }
}

const Warnings = z.array(z.string());

function zodIssues(err: z.ZodError): AgentIssue[] {
  return err.issues.map((i) => ({ code: "SCHEMA", message: `${i.path.join(".")}: ${i.message}` }));
}

function parseOrThrow<T>(step: AgentOutputError["step"], schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new AgentOutputError(step, zodIssues(r.error));
  return r.data;
}

function checkPlan(step: AgentOutputError["step"], data: PlanData, extra: AgentIssue[] = []) {
  const issues: AgentIssue[] = [...validatePlanData(data), ...extra];
  if (issues.length > 0) throw new AgentOutputError(step, issues);
}

const emptyPlan = (ctx: PlanContext): PlanData => ({ ...ctx, tasks: [] });

/** 결과가 요청한 과목이 아닌 다른 과목에 붙은 경우 */
const wrongCourse = (kind: string, items: { id: string; course_id: string }[], course: Course): AgentIssue[] =>
  items
    .filter((x) => x.course_id !== course.course_id)
    .map((x) => ({ code: "WRONG_COURSE", id: x.id, message: `요청한 과목이 아닌 과목(${x.course_id})의 ${kind}입니다` }));

function requireText(text: string) {
  if (!text.trim()) throw new AgentInputError("붙여넣은 외부 AI 텍스트가 비어 있습니다");
}

/** agent 내부 생성 경로가 공유하는 과업 출력 검증. */
export function checkTasks(step: AgentOutputError["step"], ctx: PlanContext, existing: Task[], raw: BuildTasksResult): BuildTasksResult {
  const out = parseOrThrow(step, z.object({ tasks: z.array(Task), meta: z.array(TaskBlockMeta) }), raw);
  const extra: AgentIssue[] = [];
  const metaIds = out.meta.map((m) => m.task_id);
  for (const t of out.tasks) {
    if (metaIds.filter((id) => id === t.task_id).length !== 1) {
      extra.push({ code: "META_MISMATCH", id: t.task_id, message: `블록(${t.task_id})의 예상시간·수행 지침이 정확히 하나가 아닙니다` });
    }
    // 새 블록은 아직 수행 전이어야 함 — 잔여율·메모는 코드가 수행 기록으로만 바꿈
    if (t.remaining_percent !== 100 || t.resume_note !== null) {
      extra.push({ code: "NOT_FRESH", id: t.task_id, message: `새 블록(${t.task_id})의 잔여율은 100, 메모는 비어 있어야 합니다` });
    }
  }
  const taskIds = new Set(out.tasks.map((t) => t.task_id));
  for (const id of metaIds) {
    if (!taskIds.has(id)) extra.push({ code: "META_MISMATCH", id, message: `보조값이 없는 블록(${id})을 가리킵니다` });
  }
  checkPlan(step, { ...ctx, tasks: [...existing, ...out.tasks] }, extra);
  return out;
}

/** 구현체를 감싸 모든 출력을 검증합니다. */
export function withValidation(inner: SwanAgent): SwanAgent {
  return {
    async parseSyllabus(course, kind, text, ctx) {
      requireText(text);
      const raw = await inner.parseSyllabus(course, kind, text, ctx);
      const out = parseOrThrow<ParseSyllabusResult>(
        "parseSyllabus",
        z.object({ chapters: z.array(Chapter), units: z.array(StudyUnit), warnings: Warnings }),
        raw,
      );
      checkPlan(
        "parseSyllabus",
        { ...emptyPlan(ctx), chapters: [...ctx.chapters, ...out.chapters], units: [...ctx.units, ...out.units] },
        [
          ...wrongCourse("챕터", out.chapters.map((c) => ({ id: c.chapter_id, course_id: c.course_id })), course),
          // 새 단원은 이번에 만든 챕터에만 붙어야 함
          ...out.units
            .filter((u) => !out.chapters.some((c) => c.chapter_id === u.chapter_id))
            .map((u): AgentIssue => ({ code: "WRONG_COURSE", id: u.unit_id, message: `단원(${u.name})이 이번 해석 결과의 챕터에 속하지 않습니다` })),
        ],
      );
      return out;
    },

    async parseProblemList(course, text, ctx) {
      requireText(text);
      const raw = await inner.parseProblemList(course, text, ctx);
      const out = parseOrThrow<ParseProblemListResult>(
        "parseProblemList",
        z.object({ problemSets: z.array(ProblemSet), questions: z.array(QuestionItem), warnings: Warnings }),
        raw,
      );
      checkPlan(
        "parseProblemList",
        { ...emptyPlan(ctx), problemSets: [...ctx.problemSets, ...out.problemSets], questions: [...ctx.questions, ...out.questions] },
        [
          ...wrongCourse("자료", out.problemSets.map((p) => ({ id: p.problem_set_id, course_id: p.course_id })), course),
          ...out.questions
            .filter((q) => !out.problemSets.some((p) => p.problem_set_id === q.problem_set_id))
            .map((q): AgentIssue => ({ code: "WRONG_COURSE", id: q.question_id, message: `문항(${q.label})이 이번 해석 결과의 자료에 속하지 않습니다` })),
        ],
      );
      return out;
    },

    async buildInitialTasks(ctx, options) {
      // 허용하지 않은 강도는 구현체에 넘기지 않음 (#113). 생략하면 기본값으로 채워 구현체는 항상 강도를 받음
      const parsed = StudyIntensity.safeParse(options?.intensity ?? DEFAULT_STUDY_INTENSITY);
      if (!parsed.success) throw new AgentInputError(`학습 강도는 ${StudyIntensity.options.join(", ")} 중 하나여야 합니다`);
      return checkTasks("buildInitialTasks", ctx, [], await inner.buildInitialTasks(ctx, { intensity: parsed.data }));
    },

    async buildExtraTasks(ctx, existing, userRequest) {
      if (!userRequest.trim()) throw new AgentInputError("추가 요청 내용이 비어 있습니다");
      return checkTasks("buildExtraTasks", ctx, existing, await inner.buildExtraTasks(ctx, existing, userRequest));
    },
  };
}
