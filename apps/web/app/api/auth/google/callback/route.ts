// Google 로그인 콜백 (#261): GET /api/auth/google/callback?code&state
//  시도 쿠키 확인 → code를 id_token으로 → 로그인(처음이면 가입) → 세션 쿠키와 함께 가려던 화면으로
//  실패하면 /login?error=<코드>&next=… (브라우저 이동이라 JSON 대신 화면으로 알림)
import { logServerError, newErrorRef } from "@/lib/server/error-log";
import { ATTEMPT_COOKIE, attemptCookie, AuthError, enter, exchangeLoginCode, loginConfig, readAttempt, sessionCookie } from "@/lib/server/login";
import { getAccounts } from "@/lib/server/repo";
import type { LoginErrorCode } from "@/lib/shared/auth-rules";

// 요청마다 처리하므로 정적 생성하지 않음
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const cookieOf = (req: Request, name: string) =>
  req.headers.get("cookie")?.split(/;\s*/).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1) ?? null;

export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const config = loginConfig();
  const origin = config?.origin ?? url.origin;
  const attempt = readAttempt(cookieOf(req, ATTEMPT_COOKIE));
  const go = (path: string, session?: string) => {
    const headers = new Headers({ location: new URL(path, origin).toString(), "cache-control": "no-store" });
    headers.append("set-cookie", attemptCookie(null)); // 시도는 한 번만
    if (session) headers.append("set-cookie", session);
    return new Response(null, { status: 303, headers });
  };
  const fail = (code: LoginErrorCode, ref?: string) => go(`/login?${new URLSearchParams({ error: code, ...(ref ? { ref } : {}), ...(attempt && attempt.next !== "/" ? { next: attempt.next } : {}) })}`);

  if (!config) return fail("LOGIN_NOT_CONFIGURED");
  // 다른 브라우저에서 시작했거나(카톡 안에서 시작 → 외부에서 끝) 10분이 지남, 또는 남이 만든 주소
  if (!attempt || url.searchParams.get("state") !== attempt.state) return fail("LOGIN_EXPIRED");
  const code = url.searchParams.get("code");
  if (url.searchParams.get("error") || !code) return fail("LOGIN_CANCELLED");
  try {
    const now = new Date();
    const r = await enter(getAccounts(), await exchangeLoginCode(config, url.origin, code, attempt, now), attempt.code, now);
    return go(attempt.next, sessionCookie(r.token, r.expiresAt));
  } catch (e) {
    if (e instanceof AuthError) return fail(e.code);
    const ref = newErrorRef();
    await logServerError(req, e, ref, 500);
    return fail("GOOGLE_FAILED", ref);
  }
}
