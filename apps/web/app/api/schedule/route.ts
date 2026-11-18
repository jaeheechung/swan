// F05 S02 스케줄 조회: GET /api/schedule — 시각별 배정(지난 배정 포함, is_past) + 보류 후보
import { handler } from "@/lib/server/http";
import { getScheduleView } from "@/lib/server/planning";
import { currentUserId, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = handler(async () => {
  const userId = await currentUserId();
  return Response.json({ schedule: await getScheduleView(getRepo(), userId) });
});
