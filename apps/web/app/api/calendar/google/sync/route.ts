// 캘린더 다시 동기화 (#210): POST /api/calendar/google/sync → Google 일정을 다시 읽어 바쁜 시간 교체 + 재계획
//   응답 {status, busy, schedule}. 연결 없음 409 GOOGLE_NOT_CONNECTED · 설정 없음 409 GOOGLE_NOT_CONFIGURED · 권한 만료 401 GOOGLE_AUTH_FAILED
import { handler } from "@/lib/server/http";
import { syncGoogleCalendarAndReplan } from "@/lib/server/planning";
import { currentUserId, getRepo } from "@/lib/server/repo";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = handler(async () => {
  const userId = await currentUserId();
  return Response.json(await syncGoogleCalendarAndReplan(getRepo(), userId));
});
