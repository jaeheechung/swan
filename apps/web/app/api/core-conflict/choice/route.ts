// 핵심 충돌 선택 (#101, F11·F09): POST /api/core-conflict/choice {conflict_id, keep_task_id}
//   conflict_id·두 과업·두 안은 GET /api/schedule의 schedule.core_conflict (재계획 응답의 schedule에도 있음)
//   → 고른 안을 남기는 쪽으로 저장 + 재계획, 응답 200 {conflict_id, keep_task_id, applied, schedule}
//   지난 충돌이면 409 CONFLICT_STALE(다시 조회), 두 과업이 아니면 400 NOT_IN_CONFLICT
// TODO(프론트 파트): S02에서 core_conflict.options 두 안(남길 과업·보류할 과업)을 보여 주고 고르게 하기
import { z } from "zod";
import { handler, PathId, readJson } from "@/lib/server/http";
import { chooseCoreConflictOption } from "@/lib/server/planning";
import { currentUserId, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const Body = z.strictObject({ conflict_id: PathId, keep_task_id: PathId });

export const POST = handler(async (req) => {
  const body = await readJson(req, Body);
  const userId = await currentUserId();
  return Response.json(await chooseCoreConflictOption(getRepo(), userId, body));
});
