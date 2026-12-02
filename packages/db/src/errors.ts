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
/** 과목의 실행 기록·블록 수 (과목 삭제·자료 재제출 판정에 같이 씀) */
export interface CourseActivityCounts {
  sessions: number;
  progress_records: number;
  tasks: number;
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
    public readonly counts: CourseActivityCounts,
  ) {
    super(
      code === "COURSE_HAS_RECORDS"
        ? "실행 기록(타이머 세션·수행률)이 있어 과목을 삭제할 수 없습니다"
        : "블록(계획)이 있어 과목을 삭제할 수 없습니다",
    );
  }
}
/**
 * 자료 재제출 교체 거부 (F02·F03, #83) → API는 409, code를 그대로 응답 코드로 씀.
 * 판정은 과목 삭제(#80)와 같음(실행 기록 먼저 → 블록). 지울 해석 결과가 있을 때만 판정함(repository.replaceCourseSource).
 */
export class SourceNotReplaceableError extends ConflictError {
  constructor(
    public readonly code: "COURSE_HAS_RECORDS" | "COURSE_HAS_BLOCKS",
    public readonly counts: CourseActivityCounts,
  ) {
    super(
      code === "COURSE_HAS_RECORDS"
        ? "실행 기록(타이머 세션·수행률)이 있는 과목은 같은 자료를 다시 제출할 수 없습니다"
        : "블록(계획)이 있는 과목은 같은 자료를 다시 제출할 수 없습니다",
    );
  }
}
/**
 * 학습범위(대단원·중단원) 삭제 거부 (F02, #229) → API는 409, code를 그대로 응답 코드로 씀.
 * 구현 가정: 블록·실행 기록이 있는 과목은 단원을 지우지 않음 — 과업의 선행조건·범위가 그 단원을 가리킬 수 있어서.
 * 판정은 과목 삭제(#80)·자료 교체(#83)와 같음(실행 기록 먼저 → 블록). 이름 바꾸기는 ID가 그대로라 막지 않음.
 */
export class ScopeNotDeletableError extends ConflictError {
  constructor(
    public readonly code: "COURSE_HAS_RECORDS" | "COURSE_HAS_BLOCKS",
    public readonly counts: CourseActivityCounts,
  ) {
    super(
      code === "COURSE_HAS_RECORDS"
        ? "실행 기록(타이머 세션·수행률)이 있는 과목은 단원을 지울 수 없습니다"
        : "블록(계획)이 있는 과목은 단원을 지울 수 없습니다",
    );
  }
}
/**
 * 기출 직접 입력·지우기 거부 (F03, #228) → API는 409, code를 그대로 응답 코드로 씀.
 * 구현 가정: 최초 계획이 이미 있는 과목은 기출을 더하거나 지우지 않음 — 기출문제풀이 과업은 최초 계획에서만 생기므로.
 */
export class ExamSetLockedError extends ConflictError {
  constructor(
    public readonly code: "COURSE_HAS_RECORDS" | "COURSE_HAS_BLOCKS",
    public readonly counts: CourseActivityCounts,
  ) {
    super(
      code === "COURSE_HAS_RECORDS"
        ? "실행 기록(타이머 세션·수행률)이 있는 과목은 기출을 바꿀 수 없습니다"
        : "계획(블록)이 이미 있는 과목은 기출을 바꿀 수 없습니다",
    );
  }
}
/** 이미 쓰는 로그인 ID (409 LOGIN_ID_TAKEN, #87) */
export class LoginIdTakenError extends ConflictError {
  readonly code = "LOGIN_ID_TAKEN" as const;
  constructor() {
    super("이미 쓰고 있는 아이디예요. 다른 아이디를 골라 주세요");
  }
}
/** 같은 request_id로 다른 내용이 옴 (409 REQUEST_ID_REUSED, 하루 정리 #88) — 새 요청 ID로 보내야 함 */
export class RequestIdReusedError extends ConflictError {
  readonly code = "REQUEST_ID_REUSED" as const;
  constructor() {
    super("같은 요청 ID로 다른 내용이 왔습니다. 새 요청이면 새 요청 ID를 쓰세요");
  }
}
/**
 * 하루 정리 항목 거부 (#88) → API는 409, code를 그대로 응답 코드로, issues에 어느 배정인지(block_id).
 * 하나라도 걸리면 요청 전체를 적용하지 않음.
 *  - BLOCK_NOT_PAST: 배정이 아직 끝나지 않음(end > now) — 진행 중·앞으로의 배정은 타이머·수행률 경로
 *  - BLOCK_ALREADY_REVIEWED: 그 배정에 이미 연결된 수행률 기록이 있음 (이중 적용 방지, 정정 UX는 §11 미정)
 *  - TASK_COMPLETED: 적용 시점에 그 블록의 잔여율이 0 (같은 요청의 앞 항목으로 완료된 경우 포함)
 *  - SESSION_ACTIVE: 그 배정에 실행 중(RUNNING·PAUSED) 세션이 있음 — 타이머를 종료한 뒤
 */
export type ReviewBlockErrorCode = "BLOCK_NOT_PAST" | "BLOCK_ALREADY_REVIEWED" | "TASK_COMPLETED" | "SESSION_ACTIVE";
const REVIEW_BLOCK_MESSAGES: Record<ReviewBlockErrorCode, string> = {
  BLOCK_NOT_PAST: "아직 끝나지 않은 배정은 하루 정리로 기록할 수 없습니다. 타이머·수행률 입력을 쓰세요",
  BLOCK_ALREADY_REVIEWED: "이미 수행률이 기록된 배정입니다",
  TASK_COMPLETED: "이미 완료된 블록입니다 (잔여율 0)",
  SESSION_ACTIVE: "실행 중인 타이머가 있는 배정입니다. 타이머를 종료한 뒤 수행률을 입력하세요",
};
export class ReviewBlockError extends ConflictError {
  constructor(
    public readonly code: ReviewBlockErrorCode,
    public readonly blockId: string,
  ) {
    super(`${REVIEW_BLOCK_MESSAGES[code]} (배정 ${blockId})`);
  }
}
