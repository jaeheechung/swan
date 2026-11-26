// F12 S03 전체 과업: GET /api/overview — 과목 → 대단원 → 중단원 → 활동 → 과업 (#104, 기존 과목 → 활동 묶음도 유지). 완료·부분 수행·보류 후보를 각각 표시
import { handler } from "@/lib/server/http";
import { getOverview } from "@/lib/server/planning";
import { currentUserId, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = handler(async () => {
  const userId = await currentUserId();
  return Response.json(await getOverview(getRepo(), userId));
});
