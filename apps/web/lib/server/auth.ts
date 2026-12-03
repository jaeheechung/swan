/**
 * 요청의 사용자 구분 (#87). 로그인 방식(#6)과 무관한 부분만 둠.
 * repo.ts의 currentUserId()가 이 에러를 던지고, http.ts가 401로 바꿈 (라우트 테스트가 repo.ts를 통째로 mock해도
 * http.ts의 instanceof 판정이 깨지지 않도록 repo.ts와 따로 둠).
 */

/** 로그인하지 않은(세션 사용자가 없는) 요청 → API는 401 */
export class UnauthenticatedError extends Error {
  readonly code = "UNAUTHENTICATED" as const;
  constructor() {
    super("로그인이 필요합니다");
  }
}

/** 데모 초기화(POST /api/demo/reset)를 쓸 수 있는가. 요청 시점에 판단 (빌드 시점 값으로 고정하지 않도록 process.env를 대괄호로 읽음) */
export function demoResetAllowed(): boolean {
  return process.env["NODE_ENV"] !== "production" || process.env["SWAN_ALLOW_DEMO_RESET"] === "1";
}
