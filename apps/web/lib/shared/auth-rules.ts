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

/**
 * 로그인 없이 볼 수 있는 화면. 서비스 소개·개인정보처리방침은 Google OAuth 심사(브랜드 확인)가
 * "로그인하지 않은 사람도 볼 수 있는 홈페이지·개인정보처리방침"을 요구해서 공개함. 사용자 데이터를 다루지 않음
 */
export const PUBLIC_PAGES: readonly string[] = ["/login", "/about", "/privacy"];
export const isPublicPage = (pathname: string): boolean => PUBLIC_PAGES.includes(pathname);

/** 로그인 실패 종류 (콜백은 브라우저 이동이라 /login?error=<코드>로 알림) */
export type LoginErrorCode = "LOGIN_NOT_CONFIGURED" | "LOGIN_EXPIRED" | "LOGIN_CANCELLED" | "GOOGLE_FAILED" | "SIGNUP_REQUIRED" | "SIGNUP_CODE" | "SIGNUP_CLOSED" | "SIGNUP_FULL";
export const LOGIN_ERROR_TEXT: Record<LoginErrorCode, string> = {
  LOGIN_NOT_CONFIGURED: "Google 로그인이 아직 설정되지 않았어요. SWAN 팀에 알려 주세요",
  LOGIN_EXPIRED: "로그인 시간이 지났거나 다른 브라우저에서 시작했어요. 이 화면에서 다시 눌러 주세요",
  LOGIN_CANCELLED: "로그인을 취소했어요",
  GOOGLE_FAILED: "Google 로그인을 마치지 못했어요. 잠시 뒤 다시 시도해 주세요",
  SIGNUP_REQUIRED: "처음 오셨네요. 아래에 가입 코드를 적고 다시 눌러 주세요",
  SIGNUP_CODE: "가입 코드가 맞지 않아요. 이미 가입했으면 칸을 비우고 다시 눌러 주세요",
  SIGNUP_CLOSED: "지금은 새 가입을 받지 않아요",
  SIGNUP_FULL: "정한 인원이 모두 차서 새 가입을 받지 않아요",
};

/**
 * 앱 안 브라우저(웹뷰)인가. Google은 웹뷰에서의 로그인을 막음(disallowed_useragent) → 외부 브라우저로 안내해야 함.
 * 이름을 아는 앱(카카오톡·인스타그램·네이버·에브리타임 등) + 이름을 몰라도 웹뷰의 특징: Android "; wv)", iOS는 Safari 표시가 없음.
 */
export function inAppBrowser(ua: string): "kakaotalk" | "android" | "ios" | null {
  if (/KAKAOTALK/i.test(ua)) return "kakaotalk";
  const known = /everytime|Instagram|FBAN|FBAV|FB_IAB|NAVER\(inapp|DaumApps|Line\/|Twitter|Threads|Barcelona|Slack|Discord|TikTok|musical_ly/i.test(ua);
  if (/Android/i.test(ua)) return known || /;\s*wv\)/.test(ua) ? "android" : null;
  if (/iPhone|iPad|iPod/i.test(ua)) return known || !/Safari\//.test(ua) ? "ios" : null;
  return null;
}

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
