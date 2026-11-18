// F06 타이머 정지·재개·종료: POST /api/sessions/:sessionId/events {type: PAUSE|RESUME|END}
// 종료는 세션의 종료일 뿐 100% 완료가 아님 — 수행률은 /api/tasks/:taskId/progress로 따로 응답
import { z } from "zod";
import { handler, PathId, readJson } from "@/lib/server/http";
import { currentUserId, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const Body = z.object({ type: z.enum(["PAUSE", "RESUME", "END"]) });

export const POST = handler(async (req, { params }: { params: Promise<{ sessionId: string }> }) => {
  const sessionId = PathId.parse((await params).sessionId);
  const { type } = await readJson(req, Body);
  const userId = await currentUserId();
  // 구현 가정: 타이머 이벤트 시각은 서버 시각
  const session = await getRepo().applyTimerEvent(userId, sessionId, type, new Date().toISOString());
  return Response.json({ session });
});
