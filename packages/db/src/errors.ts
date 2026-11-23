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
