// 로그인: POST /api/auth/login {login_id, password} → { user: { login_id } } + 세션 쿠키. 틀리면 401 INVALID_LOGIN, 잠기면 429 LOGIN_LOCKED (#87)
import { handler, readJson } from "@/lib/server/http";
import { login, LoginBody, sessionCookie } from "@/lib/server/login";
import { getAccounts } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = handler(async (req) => {
  const r = await login(getAccounts(), await readJson(req, LoginBody));
  return Response.json({ user: { login_id: r.user.login_id } }, { status: 200, headers: { "set-cookie": sessionCookie(r.token, r.expiresAt) } });
});
