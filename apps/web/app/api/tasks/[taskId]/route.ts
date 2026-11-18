// S04 과업 상세: GET /api/tasks/:taskId — 블록·과목·지침·범위 이름·진행 중 세션·수행률 기록·실제 학습시간
import { handler, PathId } from "@/lib/server/http";
import { getTaskDetail } from "@/lib/server/planning";
import { currentUserId, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = handler(async (_req, { params }: { params: Promise<{ taskId: string }> }) => {
  const taskId = PathId.parse((await params).taskId);
  const userId = await currentUserId();
  return Response.json(await getTaskDetail(getRepo(), userId, taskId));
});
