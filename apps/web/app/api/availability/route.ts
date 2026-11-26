// 가용시간: GET /api/availability → {windows, weekly} (저장된 날짜 구간과 요일 패턴. 둘 중 하나만 채워져 있음)
// PUT /api/availability 본문은 둘 중 정확히 하나 (둘 다·둘 다 없음은 400):
//   {windows: [{start, end}]}                 날짜 구간 직접 입력 (기존 형식, 응답 {windows, schedule}). 요일 패턴은 비움
//   {weekly: [{weekday: "MON", start: "19:00", end: "22:00"}]}  요일별 시간 (#92) → 패턴 그대로 저장, 날짜 구간은 비움.
//     날짜로 펼치는 일은 재계획 때 스케줄러가 함(설계 정리 D1). 응답 {weekly, windows(화면용으로 펼친 구간), schedule}
// 구현 가정: Google Calendar 연동 대신 수동 입력 (§11 캘린더 연동 세부 미정). TODO(백엔드 파트): 캘린더 연동 시 교체
// TODO(프론트 파트): S01(plan-builder)에 요일별 시작·종료 입력(7줄, 종료 "자정"=24:00) → PUT {weekly}.
//   과목 추가·시험일 변경 뒤에 다시 보낼 필요 없음 (다음 재계획이 새 시험일까지 펼침)
import { handler, readJson } from "@/lib/server/http";
import { saveAvailabilityAndReplan, saveWeeklyAvailabilityAndReplan } from "@/lib/server/planning";
import { currentUserId, getRepo } from "@/lib/server/repo";
import { AvailabilityUpdate, fromStoredSlot } from "@/lib/shared/weekly-availability";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = handler(async () => {
  const userId = await currentUserId();
  const repo = getRepo();
  const [windows, weekly] = await Promise.all([repo.listAvailability(userId), repo.listWeeklyAvailability(userId)]);
  return Response.json({ windows, weekly: weekly.map(fromStoredSlot) });
});

/** 가용시간 변경은 재계획 트리거 (§4.5 "캘린더 일정 변경"). 저장과 재계획은 한 트랜잭션 (#84) */
export const PUT = handler(async (req) => {
  const body = await readJson(req, AvailabilityUpdate);
  const userId = await currentUserId();
  if (body.weekly !== undefined) return Response.json(await saveWeeklyAvailabilityAndReplan(getRepo(), userId, body.weekly));
  return Response.json(await saveAvailabilityAndReplan(getRepo(), userId, body.windows ?? []));
});
