// 데모 초기화: POST /api/demo/reset — 데모 사용자의 과목·가용시간·배정을 모두 지움
// TODO(백엔드 파트): 로그인 도입 시 제거
import { handler } from "@/lib/server/http";
import { currentUserId, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = handler(async () => {
  const userId = await currentUserId();
  await getRepo().resetUserData(userId);
  return Response.json({ ok: true });
});
