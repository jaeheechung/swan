/**
 * 로그인 규칙 (#87) — 서버·proxy·화면이 함께 씀. 순수 계산 (DB·Node 전용 모듈 없음)
 */
export const SESSION_COOKIE = "swan_session";

/**
 * 로그인이 필수인가. 운영 빌드(NODE_ENV=production)는 **언제나 필수**이고 끄는 설정은 없음.
 * 구현 가정: 로컬 개발(pnpm dev)은 지금처럼 로그인 없이 데모 사용자로 쓰고, SWAN_REQUIRE_LOGIN=1이면 운영처럼 동작.
 */
export const loginRequired = (env: Record<string, string | undefined> = process.env): boolean =>
  env["NODE_ENV"] === "production" || env["SWAN_REQUIRE_LOGIN"] === "1";

/** 로그인 뒤 돌아갈 화면: 우리 사이트 안의 경로만 (다른 사이트로 보내지 않음). API·로그인 화면은 홈으로 */
export function safeNext(next: string | null | undefined): string {
  if (!next || !/^\/(?![/\\])[^\\\s]*$/.test(next)) return "/";
  return /^\/(api|login)(\/|\?|$)/.test(next) ? "/" : next;
}

/**
 * 다른 사이트가 사용자의 쿠키로 보낸 쓰기 요청인가 (CSRF). 쿠키가 SameSite=Lax라 기본으로 막히지만 한 번 더 확인.
 * Origin이 없는 요청(브라우저가 아닌 호출)은 사용자 쿠키를 훔쳐 쓸 수 없으므로 통과.
 */
export function crossSiteWrite(method: string, origin: string | null, host: string | null): boolean {
  if (["GET", "HEAD", "OPTIONS"].includes(method) || !origin) return false;
  try {
    return new URL(origin).host !== host;
  } catch {
    return true; // "null" 등
  }
}
