// F09 추가 블록 요청: POST /api/extra-requests {request_id, text, course_id?}
//   → 201 { request_id, duplicate: false, message: null, added: [{ task, placement, hold_reason, blocks }], schedule }
//   → 200 빈 결과(message: "추가할 블록이 없습니다") 또는 같은 request_id 재전송(duplicate: true, 에이전트 재호출 없음)
// 새 블록 구성만 LLM, 저장 후 재계획(코드). 기존 블록의 잔여율·메모·실행 기록은 바뀌지 않음.
// 구현 가정(§11 추가 요청 통제): 텍스트 2,000자, 새 블록 최대 10개(초과 422 EXTRA_LIMIT), request_id는 사용자별
// 오류: 400 VALIDATION / 404 NOT_FOUND / 409 CONFLICT·REQUEST_IN_PROGRESS·REQUEST_ID_REUSED / 422 EXTRA_LIMIT·AGENT_OUTPUT·PLAN_VALIDATION
import { ExtraRequestInput } from "@swan/db";
import { handler, readJson } from "@/lib/server/http";
import { requestExtraBlocks } from "@/lib/server/planning";
import { currentUserId, getAgent, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = handler(async (req) => {
  const body = await readJson(req, ExtraRequestInput);
  const userId = await currentUserId();
  const result = await requestExtraBlocks(getRepo(), getAgent(), userId, body);
  // 새 블록을 이번에 저장했으면 201, 빈 결과·재전송은 200
  return Response.json(result, { status: !result.duplicate && result.message === null ? 201 : 200 });
});
