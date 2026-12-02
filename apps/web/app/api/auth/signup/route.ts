// 가입: POST /api/auth/signup {login_id, password, code?} → 201 { user: { login_id } } + 세션 쿠키. 코드가 틀리면 403 SIGNUP_CODE, 닫혔으면 403 SIGNUP_CLOSED, 아이디가 겹치면 409 LOGIN_ID_TAKEN (#87)
import { handler, readJson } from "@/lib/server/http";
import { sessionCookie, signup, SignupBody } from "@/lib/server/login";
import { getAccounts } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = handler(async (req) => {
  const r = await signup(getAccounts(), await readJson(req, SignupBody));
  return Response.json({ user: { login_id: r.user.login_id } }, { status: 201, headers: { "set-cookie": sessionCookie(r.token, r.expiresAt) } });
});
