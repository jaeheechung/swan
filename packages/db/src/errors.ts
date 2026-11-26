/**
 * 저장소 계층 에러 (repository.ts·lock.ts가 함께 쓰므로 순환 import를 피해 분리, repository.ts에서 다시 내보냄)
 */
import type { ValidationIssue } from "@swan/contracts";

export class RepositoryError extends Error {}
export class NotFoundError extends RepositoryError {}
export class ConflictError extends RepositoryError {}
/** 공통 스키마 참조·소속·중복 검증 실패 (validatePlanData) */
export class PlanValidationError extends RepositoryError {
  constructor(public readonly issues: ValidationIssue[]) {
    super(`계획 데이터 검증 실패: ${issues.map((i) => `${i.code}(${i.id})`).join(", ")}`);
  }
}
/** 같은 사용자의 다른 요청이 잠금을 오래 쥐고 있어 기다리다 포기함 → API는 409 (ConflictError 분기) */
export class LockTimeoutError extends ConflictError {
  constructor() {
    super("같은 사용자의 다른 요청을 처리하는 중입니다. 잠시 후 다시 시도하세요");
  }
}
/**
 * 과목 삭제 거부 (F01, #80) → API는 409, code를 그대로 응답 코드로 씀.
 * 구현 가정(이슈 #80 제안): 블록·실행 기록이 없는 과목만 삭제. 판정은 실행 기록을 먼저 봄.
 *  - COURSE_HAS_RECORDS: 실행 기록(타이머 세션·수행률 기록)이 있음 — 지우면 연쇄 삭제로 기록이 사라짐 (§10.2)
 *  - COURSE_HAS_BLOCKS: 실행 기록은 없지만 블록(Task)이 있음 — LLM이 만든 최초 계획(F04)을 되돌릴 수 없이 지우지 않음
 */
export class CourseNotDeletableError extends ConflictError {
  constructor(
    public readonly code: "COURSE_HAS_RECORDS" | "COURSE_HAS_BLOCKS",
    public readonly counts: { sessions: number; progress_records: number; tasks: number },
  ) {
    super(
      code === "COURSE_HAS_RECORDS"
        ? "실행 기록(타이머 세션·수행률)이 있어 과목을 삭제할 수 없습니다"
        : "블록(계획)이 있어 과목을 삭제할 수 없습니다",
    );
  }
}
