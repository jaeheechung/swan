// 지금 사용자: GET /api/auth/me → { user: { login_id } | null, login_required, signup: "closed" | "code" | "open" } (#87)
//  로그인 화면과 머리글이 쓰므로 미로그인이어도 200
import { handler } from "@/lib/server/http";
import { signupMode } from "@/lib/server/login";
import { sessionUser } from "@/lib/server/repo";
import { loginRequired } from "@/lib/shared/auth-rules";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = handler(async () => {
  const user = await sessionUser();
  return Response.json({ user: user && { login_id: user.login_id }, login_required: loginRequired(), signup: signupMode() });
});
