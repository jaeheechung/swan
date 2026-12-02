// 지금 사용자: GET /api/auth/me → { user: { email } | null, login_required, configured, signup: "closed" | "code" | "open" | "full" } (#87, #261)
//  로그인 화면과 머리글이 쓰므로 미로그인이어도 200
import { handler } from "@/lib/server/http";
import { loginConfig, signupLimit, signupMode } from "@/lib/server/login";
import { getAccounts, sessionUser } from "@/lib/server/repo";
import { loginRequired } from "@/lib/shared/auth-rules";

// 요청마다 처리하므로 정적 생성하지 않음
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = handler(async () => {
  const user = await sessionUser();
  const limit = signupLimit();
  const mode = signupMode();
  // 로그인한 사람에게는 가입 상태가 필요 없으므로 세지 않음
  const full = !user && mode !== "closed" && limit !== null && (await getAccounts().count()) >= limit;
  return Response.json({ user: user && { email: user.email }, login_required: loginRequired(), configured: loginConfig() !== null, signup: full ? "full" : mode });
});
