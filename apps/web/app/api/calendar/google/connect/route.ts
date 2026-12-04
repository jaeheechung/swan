// Google 캘린더 연결 시작 (#210): GET /api/calendar/google/connect?return=/plan/new
//   → CSRF state 쿠키를 심고 Google 동의 화면(일정 읽기 전용 calendar.events.readonly)으로 302
//   설정이 없으면 돌아갈 화면으로 ?calendar=not_configured 를 붙여 302
import { randomBytes } from "node:crypto";
import { buildAuthUrl, googleConfig, redirectUriFor, safeReturn, STATE_COOKIE } from "@/lib/server/google-calendar";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const back = safeReturn(url.searchParams.get("return"));
  const config = googleConfig();
  if (!config) return Response.redirect(new URL(`${back}${back.includes("?") ? "&" : "?"}calendar=not_configured`, url.origin), 302);
  const nonce = randomBytes(16).toString("base64url");
  const state = `${nonce}.${Buffer.from(back).toString("base64url")}`;
  const res = Response.redirect(buildAuthUrl(config, redirectUriFor(config, url.origin), state), 302);
  const headers = new Headers(res.headers);
  headers.append("set-cookie", `${STATE_COOKIE}=${nonce}; Path=/api/calendar/google; HttpOnly; SameSite=Lax; Max-Age=600${url.protocol === "https:" ? "; Secure" : ""}`);
  return new Response(null, { status: 302, headers });
}
