// 로그아웃: POST /api/auth/logout → 서버의 세션을 지우고 쿠키도 지움 (#87). 이미 로그아웃된 상태여도 성공
import { handler } from "@/lib/server/http";
import { sessionCookie, tokenHash } from "@/lib/server/login";
import { getAccounts, sessionToken } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = handler(async () => {
  const token = await sessionToken();
  if (token) await getAccounts().endSession(tokenHash(token));
  return Response.json({ ok: true }, { headers: { "set-cookie": sessionCookie(null, null) } });
});
