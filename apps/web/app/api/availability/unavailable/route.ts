// 날짜별 수동 불가 구간 (#145, F01·F09): 특정 날짜에만 공부할 수 없는 시간 (예: 이번 수요일만 19~20시 약속)
// GET  /api/availability/unavailable → {unavailable: [{unavailable_id, start, end}]} (시작 시각 순)
// POST /api/availability/unavailable {start, end} → 추가 + 재계획, 201 {unavailable, schedule}
// 수정·삭제는 /api/availability/unavailable/:unavailableId (PATCH {start, end} · DELETE)
// 주간 패턴·날짜 구간(PUT /api/availability)·캘린더 일정(PUT /api/calendar/busy)과 따로 저장되고, 재계획 때 가용시간에서 뺌.
// Google 미연동 사용자도 이것만으로 동작. 구간 규칙은 날짜 구간 직접 입력과 같음 (ISO 8601 + 시간대, 시작 < 종료)
// TODO(프론트 파트): S01 가용시간 화면에 날짜별 예외 추가·수정·삭제 UI (#145, 드래그 입력은 #125)
import { handler, readJson } from "@/lib/server/http";
import { addManualUnavailableAndReplan } from "@/lib/server/planning";
import { currentUserId, getRepo } from "@/lib/server/repo";
import { DateWindow } from "@/lib/shared/weekly-availability";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = handler(async () => {
  const userId = await currentUserId();
  return Response.json({ unavailable: await getRepo().listManualUnavailable(userId) });
});

/** 불가 구간 추가는 재계획 트리거 (§4.5). 저장과 재계획은 한 트랜잭션 (#84) */
export const POST = handler(async (req) => {
  const window = await readJson(req, DateWindow);
  const userId = await currentUserId();
  return Response.json(await addManualUnavailableAndReplan(getRepo(), userId, window), { status: 201 });
});
