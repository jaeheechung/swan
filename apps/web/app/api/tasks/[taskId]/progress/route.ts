// F07 수행률·메모: POST /api/tasks/:taskId/progress {request_id, session_id?, block_id?, progress_percent, note?}
// block_id(#88, 선택): 이 응답이 어느 배정에 대한 것인지 — 하루 정리(review_status) 판정에 씀. 생략하면 세션의 배정, 둘 다 없으면 연결 안 함
// 잔여율 = 이전 잔여율 × (1 − 수행률/100) — 코드(applyProgress)로만 계산. 메모는 잔여율을 바꾸지 않음
// 메모만 수정(수행률·재계획 없음)은 PATCH /api/tasks/:taskId/note
import { ProgressSubmission } from "@swan/db";
import { handler, PathId, readJson } from "@/lib/server/http";
import { submitProgressAndReplan } from "@/lib/server/planning";
import { currentUserId, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// 같은 응답을 한 번만 적용하기 위해 클라이언트가 request_id를 만들어 보냄
const Body = ProgressSubmission.omit({ task_id: true });

export const POST = handler(async (req, { params }: { params: Promise<{ taskId: string }> }) => {
  const taskId = PathId.parse((await params).taskId);
  const body = await readJson(req, Body);
  const userId = await currentUserId();
  const result = await submitProgressAndReplan(getRepo(), userId, { ...body, task_id: taskId });
  return Response.json(result, { status: result.duplicate ? 200 : 201 });
});
