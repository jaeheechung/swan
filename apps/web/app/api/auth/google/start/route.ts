// Google 로그인 시작 (#261): POST /api/auth/google/start {next?, code?} → { url } + 시도 쿠키. 화면이 url로 이동함
//  code(가입 코드)를 적었는데 틀리면 403 SIGNUP_CODE, 로그인 설정이 없으면 503 LOGIN_NOT_CONFIGURED
import { handler, readJson } from "@/lib/server/http";
import { AuthError, loginConfig, StartBody, startLogin } from "@/lib/server/login";

// 요청마다 처리하므로 정적 생성하지 않음
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = handler(async (req) => {
  const body = await readJson(req, StartBody);
  const config = loginConfig();
  if (!config) throw new AuthError("LOGIN_NOT_CONFIGURED", 503, "Google 로그인이 아직 설정되지 않았어요. SWAN 팀에 알려 주세요");
  const { url, cookie } = startLogin(config, new URL(req.url).origin, body);
  return Response.json({ url }, { headers: { "set-cookie": cookie, "cache-control": "no-store" } });
});
