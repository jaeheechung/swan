// 고정 일정 지우기 확정 (#212): POST /api/fixed-schedule/remove {ids: ["class:<slot_id>:YYYY-MM-DD" | "cal:<busy_id>", …]}
//   → {removed}. 수업은 그날 한 번만, 캘린더 일정은 다시 동기화해도 되살아나지 않게 지움.
//   지운 시간은 다음 재계획에서 빈 시간(가용시간)으로 쓰임 — 재계획은 리플래닝 버튼(POST /api/replan, #213)
// 에러: 키 형식 400 BAD_FIXED_EVENT_ID · 없는 일정 404 · 빈 목록 400 VALIDATION
import { z } from "zod";
import { handler, readJson } from "@/lib/server/http";
import { removeFixedEvents } from "@/lib/server/planning";
import { currentUserId, getRepo } from "@/lib/server/repo";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// 구현 가정: 한 번에 최대 200개
const Body = z.object({ ids: z.array(z.string().min(1).max(300)).min(1, "지울 일정을 하나 이상 고르세요").max(200) });

export const POST = handler(async (req) => {
  const { ids } = await readJson(req, Body);
  const userId = await currentUserId();
  return Response.json(await removeFixedEvents(getRepo(), userId, ids));
});
