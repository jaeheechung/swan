// Google 캘린더 OAuth 콜백 (#210): GET /api/calendar/google/callback?code&state
//   state 쿠키 확인 → code를 토큰으로 → 저장 → 바로 동기화·재계획 → 시작한 화면으로 ?calendar=connected (실패하면 ?calendar=error&reason=코드)
import { GoogleCalendarError, googleConfig, redirectUriFor, safeReturn, STATE_COOKIE } from "@/lib/server/google-calendar";
import { connectGoogleCalendar } from "@/lib/server/planning";
import { currentUserId, getRepo } from "@/lib/server/repo";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const cookieOf = (req: Request, name: string) =>
  req.headers.get("cookie")?.split(/;\s*/).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1) ?? null;

export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const [nonce, backEnc] = (url.searchParams.get("state") ?? "").split(".");
  let back = "/";
  try {
    back = safeReturn(backEnc ? Buffer.from(backEnc, "base64url").toString("utf8") : null);
  } catch {
    back = "/";
  }
  const done = (q: string) => {
    const headers = new Headers({ location: new URL(`${back}${back.includes("?") ? "&" : "?"}${q}`, url.origin).toString() });
    headers.append("set-cookie", `${STATE_COOKIE}=; Path=/api/calendar/google; HttpOnly; SameSite=Lax; Max-Age=0`);
    return new Response(null, { status: 302, headers });
  };

  if (url.searchParams.get("error")) return done("calendar=error&reason=denied");
  const code = url.searchParams.get("code");
  if (!code || !nonce || cookieOf(req, STATE_COOKIE) !== nonce) return done("calendar=error&reason=state");
  const config = googleConfig();
  if (!config) return done("calendar=not_configured");
  try {
    const userId = await currentUserId();
    await connectGoogleCalendar(getRepo(), userId, code, redirectUriFor(config, url.origin), new Date(), { config });
    return done("calendar=connected");
  } catch (e) {
    if (!(e instanceof GoogleCalendarError)) console.error("[calendar] 연결 실패", e);
    return done(`calendar=error&reason=${e instanceof GoogleCalendarError ? e.code.toLowerCase() : "internal"}`);
  }
}
