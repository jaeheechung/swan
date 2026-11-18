/**
 * 서비스 LLM 에이전트 — 명세 §7, §8.6
 *
 * LLM이 하는 일 (딱 세 가지):
 *   1) 외부 AI 아웃풋 텍스트(실라버스·짭라버스·문제 태스크 리스트) → 3·4번 공통 스키마로 해석   [F02·F03]
 *   2) 최초 태스크 블록(7번) 구성: 범위 묶기·활동·반복 횟수·차수·수행 지침                     [F04]
 *   3) 사용자의 추가 학습 요청 → 새 태스크 블록 구성                                         [F09]
 *
 * LLM이 하지 않는 일: 수행률 해석(F07), 기존 블록 재배정(F09), 보류 후보 계산(F10), 시간 배치.
 *   → 전부 코드(@swan/contracts, @swan/scheduler).
 *
 * 모든 LLM 출력은 zod 스키마로 검증한 뒤에만 저장·스케줄러로 전달합니다.
 */
import type { Chapter, Course, ProblemSet, QuestionItem, StudyUnit, Task } from "@swan/contracts";

/** 외부 AI 아웃풋의 종류 (§4.8) */
export type ExternalOutputKind = "SYLLABUS" | "PSEUDO_SYLLABUS" | "RECALL_PROBLEM_LIST";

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

export interface PlanContext {
  courses: Course[];
  chapters: Chapter[];
  units: StudyUnit[];
  problemSets: ProblemSet[];
  questions: QuestionItem[];
}

export interface SwanAgent {
  parseSyllabus(course: Course, kind: "SYLLABUS" | "PSEUDO_SYLLABUS", text: string): Promise<ParseSyllabusResult>;
  parseProblemList(course: Course, text: string, units: StudyUnit[]): Promise<ParseProblemListResult>;
  buildInitialTasks(ctx: PlanContext): Promise<Task[]>;
  buildExtraTasks(ctx: PlanContext, existing: Task[], userRequest: string): Promise<Task[]>;
}

/**
 * 서비스가 사용자에게 보여줄 "외부 AI용 프롬프트" (F02·F03).
 * 서비스 LLM 호출 없이 정적으로 제공합니다. 문안·출력 서식은 LLM 담당이 확정.
 */
export const EXTERNAL_PROMPTS: Record<ExternalOutputKind, string> = {
  SYLLABUS: "TODO(LLM 파트): 첨부한 실라버스를 Chapter / 중단원 구조로 정리해 주세요. 출력 서식: ...",
  PSEUDO_SYLLABUS: "TODO(LLM 파트): 첨부한 학습 자료로 Chapter / 중단원 구조의 가상 실라버스를 만들어 주세요. 출력 서식: ...",
  RECALL_PROBLEM_LIST: "TODO(LLM 파트): 첨부한 연습문제 자료에서 자료 라벨·문항 번호·관련 단원을 추출해 주세요. 새 문제는 만들지 마세요. 출력 서식: ...",
};
