/**
 * 서비스 LLM 에이전트의 입출력 타입
 *
 * 공통 확정 스키마(Data 2·3·4·7)는 @swan/contracts를 그대로 씁니다.
 * 블록 보조값(TaskBlockMeta)은 7번 Task에 없는 값이라 여기서 따로 정의합니다 (구현 가정, §8.6).
 */
import type { Chapter, Course, ProblemSet, QuestionItem, StudyUnit, Task } from "@swan/contracts";
import { Id } from "@swan/contracts";
import { z } from "zod";

/** 외부 AI 아웃풋의 종류 (§4.8) */
export const ExternalOutputKind = z.enum(["SYLLABUS", "PSEUDO_SYLLABUS", "RECALL_PROBLEM_LIST"]);
export type ExternalOutputKind = z.infer<typeof ExternalOutputKind>;
export type SyllabusKind = Exclude<ExternalOutputKind, "RECALL_PROBLEM_LIST">;

/**
 * 구현 가정: LLM이 블록과 함께 내놓는 계획용 보조값 (§8.6 instruction_text·rationale, 초기 예상시간).
 * DB의 task_plan_meta 테이블에 저장됩니다. 공통 스키마가 아닙니다.
 */
export const TaskBlockMeta = z.object({
  task_id: Id,
  /** 새 과업 전체(잔여 100%)의 예상시간. 저장 전에 10분 단위로 올린다. */
  estimated_minutes: z.number().int().positive().max(24 * 60).transform((minutes) => Math.ceil(minutes / 10) * 10),
  /** 수행 지침. 예: "2025년 기출 3–5번 풀이" */
  instruction_text: z.string().trim().min(1),
  rationale: z.string().nullable().default(null),
});
export type TaskBlockMeta = z.infer<typeof TaskBlockMeta>;

/**
 * 학습 강도 (F04 최초 블록 구성 입력, #113). 공통 스키마가 아니라 에이전트 입력 옵션입니다.
 * 구현 가정(#109 결정 전): 제안 문구 "핵심 위주 / 기본 / 반복 강화" → FOCUSED / STANDARD / REINFORCED, 기본값 STANDARD.
 *  - 적용 범위: 최초 계획 요청 한 번에 하나(요청의 대상 과목 전체에 같은 값). 과목별 선택은 #109 결정 후
 *  - 저장하지 않음: 이번 생성 요청에만 쓰고 DB·재계획·추가 요청(F09)에는 남기지 않음
 *  - 과목 중요도(priority_level)와 별개 — 중요도는 스케줄링 우선순위로만 씀
 * 강도별 생성 정책(필수 활동 유지, 단계별 추가 인출·복습과 상한)은 #114. TODO(LLM 파트)
 */
export const StudyIntensity = z.enum(["FOCUSED", "STANDARD", "REINFORCED"]);
export type StudyIntensity = z.infer<typeof StudyIntensity>;
/** 구현 가정(#109 결정 전): 강도를 보내지 않은 요청(기존 클라이언트 포함)의 기본값 */
export const DEFAULT_STUDY_INTENSITY: StudyIntensity = "STANDARD";

/** 최초 블록 구성(F04) 옵션. 생략하면 { intensity: DEFAULT_STUDY_INTENSITY } */
export interface InitialTaskOptions {
  intensity: StudyIntensity;
}

/** 해석·구성에 필요한 기존 계획 맥락 (전부 검증된 공통 스키마) */
export interface PlanContext {
  courses: Course[];
  chapters: Chapter[];
  units: StudyUnit[];
  problemSets: ProblemSet[];
  questions: QuestionItem[];
}

export interface ParseSyllabusResult {
  chapters: Chapter[];
  units: StudyUnit[];
  /** 학습범위·참조가 빠졌거나 불명확한 부분 — 사용자 확인 UX로 전달 (세부 미정) */
  warnings: string[];
}

export interface ParseProblemListResult {
  problemSets: ProblemSet[];
  questions: QuestionItem[];
  warnings: string[];
}

export interface BuildTasksResult {
  tasks: Task[];
  /** tasks의 블록마다 정확히 하나 */
  meta: TaskBlockMeta[];
}

/**
 * 서비스 LLM이 하는 일 (딱 세 가지):
 *   1) 외부 AI 아웃풋 텍스트 → 3·4번 공통 스키마 해석   [F02·F03]
 *   2) 최초 태스크 블록(7번) 구성                       [F04]
 *   3) 사용자의 추가 학습 요청 → 새 태스크 블록 구성      [F09]
 *
 * ID는 LLM이 아니라 구현체의 코드가 생성합니다.
 */
export interface SwanAgent {
  /** F02: 실라버스·짭라버스 텍스트 → 3번 Chapter / StudyUnit (course 소속) */
  parseSyllabus(course: Course, kind: SyllabusKind, text: string, ctx: PlanContext): Promise<ParseSyllabusResult>;
  /** F03: 기보유 문제 태스크 리스트 → 4번 ProblemSet / QuestionItem (ctx의 단원에 연결) */
  parseProblemList(course: Course, text: string, ctx: PlanContext): Promise<ParseProblemListResult>;
  /** F04: 최초 블록 구성. ctx.courses 전체가 대상. options.intensity는 대상 과목 전체에 적용 (#113) */
  buildInitialTasks(ctx: PlanContext, options?: InitialTaskOptions): Promise<BuildTasksResult>;
  /** F09: 추가 블록 요청. 기존 블록은 바꾸지 않고 새 블록만 돌려줌 */
  buildExtraTasks(ctx: PlanContext, existing: Task[], userRequest: string): Promise<BuildTasksResult>;
}
