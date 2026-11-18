// F06 타이머 시작: POST /api/tasks/:taskId/sessions {block_id?}
import { z } from "zod";
import { handler, PathId, readJson } from "@/lib/server/http";
import { currentUserId, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const Body = z.object({ block_id: z.string().min(1).nullish() });

export const POST = handler(async (req, { params }: { params: Promise<{ taskId: string }> }) => {
  const taskId = PathId.parse((await params).taskId);
  const { block_id } = await readJson(req, Body);
  const userId = await currentUserId();
  // 구현 가정: 타이머 이벤트 시각은 서버 시각 (클라이언트 시계·오프라인 처리는 §11 미정)
  const session = await getRepo().startSession(userId, { task_id: taskId, block_id: block_id ?? null, at: new Date().toISOString() });
  return Response.json({ session }, { status: 201 });
});
