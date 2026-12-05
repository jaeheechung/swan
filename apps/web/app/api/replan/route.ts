// 수동 재계획: POST /api/replan — 코드(스케줄러)로 남은 계획을 다시 배치 (LLM 없음)
import { handler } from "@/lib/server/http";
import { replan } from "@/lib/server/planning";
import { currentUserId, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = handler(async () => {
  const userId = await currentUserId();
  return Response.json({ schedule: await replan(getRepo(), userId, "MANUAL") });
});
