// Google 캘린더 연동 상태 (#210): GET /api/calendar/google → {configured, connected, email, connected_at, last_synced_at, event_count}
// DELETE /api/calendar/google → 연결 해제 + Google에서 읽은 일정 비우기 + 재계획, 응답 {schedule}
// 연결: GET /api/calendar/google/connect → Google 동의 화면 → /api/calendar/google/callback
// 다시 동기화: POST /api/calendar/google/sync
// 구현 가정: GOOGLE_CLIENT_ID·GOOGLE_CLIENT_SECRET이 없으면 configured: false (화면은 버튼을 비활성화)
import { handler } from "@/lib/server/http";
import { disconnectGoogleCalendarAndReplan, getGoogleCalendarStatus } from "@/lib/server/planning";
import { currentUserId, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = handler(async () => {
  const userId = await currentUserId();
  return Response.json(await getGoogleCalendarStatus(getRepo(), userId));
});

export const DELETE = handler(async () => {
  const userId = await currentUserId();
  return Response.json(await disconnectGoogleCalendarAndReplan(getRepo(), userId));
});
