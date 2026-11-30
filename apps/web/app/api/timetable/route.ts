// 수업 시간표 (#209): GET /api/timetable → {source, slots} (매주 반복 수업, 요일 0=일요일 · 자정부터 분)
// DELETE /api/timetable → 시간표 연결 해제(수업 모두 지움) + 재계획, 응답 {source: null, slots: [], schedule}
// 불러오기는 POST /api/timetable/everytime {url}
import { handler } from "@/lib/server/http";
import { clearTimetableAndReplan } from "@/lib/server/planning";
import { currentUserId, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = handler(async () => {
  const userId = await currentUserId();
  const repo = getRepo();
  const [source, slots] = await Promise.all([repo.getTimetableSource(userId), repo.listClassSlots(userId)]);
  return Response.json({ source, slots });
});

/** 수업이 빠지면 가용시간이 바뀌므로 재계획 트리거 (§4.5). 저장과 재계획은 한 트랜잭션 (#84) */
export const DELETE = handler(async () => {
  const userId = await currentUserId();
  return Response.json(await clearTimetableAndReplan(getRepo(), userId));
});
