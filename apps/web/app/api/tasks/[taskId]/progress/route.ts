// F07 수행률·메모: POST /api/tasks/:taskId/progress {request_id, session_id?, progress_percent, note?}
// 잔여율 = 이전 잔여율 × (1 − 수행률/100) — 코드(applyProgress)로만 계산. 메모는 잔여율을 바꾸지 않음
// TODO(백엔드 파트): 메모만 고치는 API 없음 (저장소의 updateResumeNote는 있음, §10.2 "메모만 수정")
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
