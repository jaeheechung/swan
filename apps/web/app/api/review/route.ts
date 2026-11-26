// F07·§4.7 하루 정리: POST /api/review {request_id, items: [{block_id, progress_percent, note?}]}
//   지난 배정(end ≤ now)마다 사용자가 명시적으로 응답한 이번 수행률(안 했으면 0%)을 한 번에 적용하고 재계획은 한 번.
//   잔여율 = 이전 잔여율 × (1 − 수행률/100) — 코드(recordProgress/applyProgress)로만. 같은 블록의 여러 배정은 시작 시각 순.
//   → 201 { request_id, duplicate: false, items: [{ block_id, task_id, review_status, record }], schedule }
//   → 200 같은 request_id·같은 내용 재전송 (duplicate: true, 처음 기록 그대로, 재계획 없이 현재 일정)
// 지난 배정의 기록 상태는 GET /api/schedule의 blocks[i].review_status (RECORDED·CONFIRMED_ZERO·UNRECORDED, 앞으로의 배정은 null)
// 구현 가정(§11 하루 정리 UX): 미응답 자동 0%·다음 날 잠금·알림 없음. items 1~50개, request_id는 사용자별 8~100자, 메모 2,000자
// 오류(하나라도 걸리면 전체 미적용, BLOCK_*·TASK_COMPLETED·SESSION_ACTIVE는 issues: [{ block_id }]):
//   400 VALIDATION(형식·빈 items·50개 초과·block_id 중복·다른 키) / 404 NOT_FOUND(없는·다른 사용자의 배정)
//   409 BLOCK_NOT_PAST(끝나지 않은 배정) · BLOCK_ALREADY_REVIEWED(이미 기록이 연결된 배정) · TASK_COMPLETED(잔여율 0)
//       · SESSION_ACTIVE(실행 중 타이머) · REQUEST_ID_REUSED(같은 ID에 다른 내용) · CONFLICT(잠금 대기 초과 등)
// TODO(프론트 파트): S02 하루 정리 UI — 정리 필요 = review_status === "UNRECORDED" && task.remaining_percent > 0.
//   이 기능 전에(또는 배정 없이) 낸 수행률은 배정에 연결되지 않아 UNRECORDED로 보일 수 있으니, 정리 창에 그 블록의 최근 수행률 기록
//   (GET /api/tasks/:taskId의 progress_records)을 함께 보여 사용자가 판단하게 할 것.
// TODO(프론트 파트): 실행 화면(task-runner)에서 타이머 없이 수행률을 낼 때 POST /api/tasks/:taskId/progress에 block_id(?block=)를 함께 보낼 것 —
//   안 보내면 그 배정이 UNRECORDED로 남아 하루 정리에서 같은 배정을 다시 적용할 수 있음.
import { ReviewInput } from "@swan/db";
import { handler, readJson } from "@/lib/server/http";
import { submitDailyReview } from "@/lib/server/planning";
import { currentUserId, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = handler(async (req) => {
  const body = await readJson(req, ReviewInput);
  const userId = await currentUserId();
  const result = await submitDailyReview(getRepo(), userId, body);
  return Response.json(result, { status: result.duplicate ? 200 : 201 });
});
