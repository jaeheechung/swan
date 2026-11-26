// 캘린더 바쁜 시간 (#93): GET /api/calendar/busy → {busy}
// PUT /api/calendar/busy {busy: [{start, end}]} → 통째로 교체 + 재계획, 응답 {busy, schedule}. {busy: []}는 비우기
//   가용시간(PUT /api/availability)과 따로 저장되고, 재계획 때 가용시간에서 겹치는 부분을 뺌
//   (월 19~22시 가능 + 20~21시 일정 → 엔진에는 19~20시, 21~22시)
// 구현 가정: Google 로그인·서버 측 FreeBusy 조회가 정해지기 전(#6·#87)이라, 읽은 일정 구간을 이 API로 넘김.
//   서버가 직접 읽게 되면 같은 서비스(saveCalendarBusyAndReplan)를 부름. TODO(백엔드 파트)
// TODO(프론트 파트): 연동 화면·일정 표시
import { handler, readJson } from "@/lib/server/http";
import { saveCalendarBusyAndReplan } from "@/lib/server/planning";
import { currentUserId, getRepo } from "@/lib/server/repo";
import { CalendarBusyUpdate } from "@/lib/shared/weekly-availability";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = handler(async () => {
  const userId = await currentUserId();
  return Response.json({ busy: await getRepo().listCalendarBusy(userId) });
});

/** 캘린더 일정 변경은 재계획 트리거 (§4.5). 저장과 재계획은 한 트랜잭션 (#84) */
export const PUT = handler(async (req) => {
  const { busy } = await readJson(req, CalendarBusyUpdate);
  const userId = await currentUserId();
  return Response.json(await saveCalendarBusyAndReplan(getRepo(), userId, busy));
});
