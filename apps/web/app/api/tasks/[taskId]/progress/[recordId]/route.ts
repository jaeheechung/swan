// 수행 기록 정정 (구현 가정, 명세 §11 "기존 응답 정정"): PATCH /api/tasks/:taskId/progress/:recordId {progress_percent, note}
//   → 200 {task, record, schedule}. 같은 블록의 기록을 처음부터 다시 적용해 잔여율을 다시 계산(applyProgress)하고 재계획
//   이 블록의 기록이 아니면 404
import { ProgressRecordEdit } from "@swan/db";
import { handler, PathId, readJson } from "@/lib/server/http";
import { editProgressAndReplan } from "@/lib/server/planning";
import { currentUserId, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const PATCH = handler(async (req, { params }: { params: Promise<{ taskId: string; recordId: string }> }) => {
  const p = await params;
  const taskId = PathId.parse(p.taskId);
  const recordId = PathId.parse(p.recordId);
  const body = await readJson(req, ProgressRecordEdit);
  const userId = await currentUserId();
  return Response.json(await editProgressAndReplan(getRepo(), userId, { task_id: taskId, record_id: recordId, ...body }));
});
