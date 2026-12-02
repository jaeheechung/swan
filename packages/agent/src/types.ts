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
 *  - 저장하지 않음: 이번 생성 요청에만 쓰고 DB·재계획에는 남기지 않음
 *  - 과목 중요도(priority_level)와 별개 — 중요도는 스케줄링 우선순위와 중단원 학습 기준 시간(#227: 낮음 30·보통 40·높음 50분)에 씀
 * 강도별 생성 정책(필수 활동 유지, 단계별 추가 인출·복습과 상한)은 #114. TODO(LLM 파트)
 */
export const StudyIntensity = z.enum(["FOCUSED", "STANDARD", "REINFORCED"]);
export type StudyIntensity = z.infer<typeof StudyIntensity>;
/** 구현 가정(#109 결정 전): 강도를 보내지 않은 요청(기존 클라이언트 포함)의 기본값 */
export const DEFAULT_STUDY_INTENSITY: StudyIntensity = "STANDARD";

/** 최초 블록 구성(F04) 옵션. 생략하면 { intensity: DEFAULT_STUDY_INTENSITY } */
export interface InitialTaskOptions {
  intensity: StudyIntensity;
  /** 실라버스 해석이 돌려준 중단원별 분량 근거(#184). 있으면 단원별 예상시간을 비율로 계산한다 */
  unit_workloads?: UnitWorkload[];
  /** #228: 학생이 기출로 지정(직접 입력)한 문제 자료. 이 자료만 기출문제풀이 과업이 된다 (#91 저장 위치는 DB exam_set) */
  exam_set_ids?: string[];
  /** #228: 문항별 풀이 예상시간(10분 단위, 60분 이하). 직접 입력한 기출의 예상 시간을 문항 조각으로 나눈 값 */
  question_minutes?: { question_id: string; estimated_minutes: number }[];
}

/**
 * 강의계획서에 적힌 중단원별 분량 근거 (#184). 시간이 아니라 원문의 사실(그 단원을 다루는 주 수)만 담는다.
 * 예상시간은 최초 과업 정책(코드)이 이 비율로 계산한다. 공통 계약이 아닌 에이전트 입출력이다.
 */
export const UnitWorkload = z.object({ unit_id: Id, weeks: z.number().positive().max(52) }).strict();
export type UnitWorkload = z.infer<typeof UnitWorkload>;

/**
 * 서비스 LLM 호출 한 번의 토큰 사용량 (#198, 호출 로그용). 모델을 실제로 부른 결과에만 있다(mock·규칙 기반은 없음).
 * 다시 시도하다 실패한 시도는 응답이 없어 세지 않는다.
 */
export const AgentUsage = z.object({
  model: z.string().min(1),
  input_tokens: z.number().int().nonnegative(),
  /** 응답 토큰 + 생각(thinking) 토큰. 둘 다 출력 요금으로 계산된다 */
  output_tokens: z.number().int().nonnegative(),
  total_tokens: z.number().int().nonnegative(),
}).strict();
export type AgentUsage = z.infer<typeof AgentUsage>;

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
  /** 실제 실라버스 직접 해석(readSyllabus)에서 원문에 적힌 중단원별 주 수 (#184). 적혀 있던 단원만 */
  workloads?: UnitWorkload[];
  /** 모델을 부른 경우의 토큰 사용량 (#198) */
  usage?: AgentUsage;
}

export interface ParseProblemListResult {
  problemSets: ProblemSet[];
  questions: QuestionItem[];
  warnings: string[];
  /** 모델을 부른 경우의 토큰 사용량 (#198) */
  usage?: AgentUsage;
}

export interface BuildTasksResult {
  tasks: Task[];
  /** tasks의 블록마다 정확히 하나 */
  meta: TaskBlockMeta[];
  /** 모델을 부른 경우의 토큰 사용량 (#198). 지금 최초 과업(F04)은 규칙 기반이라 없다 */
  usage?: AgentUsage;
}

/** 실제 실라버스 직접 해석(#166)에 받을 수 있는 파일 형식 */
export const SyllabusFileMime = z.enum(["application/pdf", "image/png", "image/jpeg", "image/webp"]);
export type SyllabusFileMime = z.infer<typeof SyllabusFileMime>;

/**
 * 구현 가정(#166 운영 한도 결정 전): 파일 최대 5개·합계 4MB(#232: Vercel 함수 요청 본문 상한 4.5MB 안 — 텍스트·multipart 경계 몫을 남김),
 * 함께 붙여넣는 텍스트 최대 50,000자, 시험범위 입력 최대 200자. 더 큰 파일은 Files API가 필요해 후속.
 */
export const SYLLABUS_INPUT_LIMITS = Object.freeze({ maxFiles: 5, maxTotalBytes: 4 * 1024 * 1024, maxTextChars: 50_000, maxScopeChars: 200 });

export interface SyllabusFile {
  /** 사용자가 올린 파일 이름 (안내 메시지용) */
  name: string;
  mime_type: SyllabusFileMime;
  data: Uint8Array;
}

/** 실제 실라버스(강의계획서)를 서비스 LLM이 직접 읽을 때의 입력 (#166). 파일과 텍스트 중 하나 이상 */
export interface ReadSyllabusInput {
  files: SyllabusFile[];
  /** 파일 대신 또는 함께 붙여넣은 강의계획서 텍스트 */
  text?: string;
  /** 사용자가 적은 시험범위 한 줄 (예: "3~7주차", "중간고사 이후 전부"). 비우면 계획서에 적힌 범위 → 없으면 전체 */
  exam_scope?: string;
  /**
   * #221 리뷰(#187 결정성): 같은 내용(파일 SHA-256·텍스트·시험범위)을 다시 올렸을 때 그 과목에 지금 저장된 대단원 묶음.
   * 원문에 대단원이 없어 묶기가 필요할 때, 뽑은 중단원 이름·순서가 이것과 같으면 묶기를 다시 맡기지 않고 이 묶음을 그대로 씀
   * (같은 파일 → 같은 대단원 경계·이름). 호출자(서버)가 내용이 같은지 판단해 넘김.
   */
  previous?: { chapters: { name: string; units: string[] }[] };
}

/**
 * 서비스 LLM이 하는 일 (딱 두 가지, AGENTS.md 1-4):
 *   1) 학습 자료 해석 → 3·4번 공통 스키마      [F02·F03] 외부 AI 아웃풋 텍스트, 실제 실라버스 파일·텍스트(#166)
 *   2) 최초 태스크 블록(7번) 구성               [F04]
 * 사용자 추가 블록 요청(F09의 새 블록 생성)은 결정 #172로 제거했습니다. 재계획(기존 블록 재배정)은 스케줄러 코드입니다.
 *
 * ID는 LLM이 아니라 구현체의 코드가 생성합니다.
 */
export interface SwanAgent {
  /** F02: 실라버스·짭라버스 텍스트 → 3번 Chapter / StudyUnit (course 소속) */
  parseSyllabus(course: Course, kind: SyllabusKind, text: string, ctx: PlanContext): Promise<ParseSyllabusResult>;
  /** F02 (#166): 실제 실라버스 파일(PDF·이미지)·텍스트를 직접 읽어 3번 Chapter / StudyUnit으로. 시험범위 안의 단원만 */
  readSyllabus(course: Course, input: ReadSyllabusInput, ctx: PlanContext): Promise<ParseSyllabusResult>;
  /** F03: 기보유 문제 태스크 리스트 → 4번 ProblemSet / QuestionItem (ctx의 단원에 연결) */
  parseProblemList(course: Course, text: string, ctx: PlanContext): Promise<ParseProblemListResult>;
  /** F04: 최초 블록 구성. ctx.courses 전체가 대상. options.intensity는 대상 과목 전체에 적용 (#113) */
  buildInitialTasks(ctx: PlanContext, options?: InitialTaskOptions): Promise<BuildTasksResult>;
}
