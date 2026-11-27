// 날짜별 수동 불가 구간 하나 수정·삭제 (#145): PATCH {start, end} · DELETE → {unavailable, schedule}
// 다른 날짜의 예외·주간 패턴·캘린더 일정은 그대로. 다른 사용자의 구간·없는 구간은 404. 저장과 재계획은 한 트랜잭션 (#84)
import { handler, PathId, readJson } from "@/lib/server/http";
import { deleteManualUnavailableAndReplan, updateManualUnavailableAndReplan } from "@/lib/server/planning";
import { currentUserId, getRepo } from "@/lib/server/repo";
import { DateWindow } from "@/lib/shared/weekly-availability";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Ctx = { params: Promise<{ unavailableId: string }> };

export const PATCH = handler(async (req, { params }: Ctx) => {
  const id = PathId.parse((await params).unavailableId);
  const window = await readJson(req, DateWindow);
  const userId = await currentUserId();
  return Response.json(await updateManualUnavailableAndReplan(getRepo(), userId, id, window));
});

export const DELETE = handler(async (_req, { params }: Ctx) => {
  const id = PathId.parse((await params).unavailableId);
  const userId = await currentUserId();
  return Response.json(await deleteManualUnavailableAndReplan(getRepo(), userId, id));
});
