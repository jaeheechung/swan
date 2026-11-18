// 가용시간: GET /api/availability, PUT /api/availability {windows: [{start, end}]}
// 구현 가정: Google Calendar 연동 대신 수동 입력 (§11 캘린더 연동 세부 미정). TODO(백엔드 파트): 캘린더 연동 시 교체
import { z } from "zod";
import { handler, readJson } from "@/lib/server/http";
import { replan } from "@/lib/server/planning";
import { currentUserId, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// 구현 가정: 한 번에 최대 500개 구간
const Body = z.object({
  windows: z
    .array(
      z
        .object({ start: z.iso.datetime({ offset: true }), end: z.iso.datetime({ offset: true }) })
        .refine((w) => new Date(w.start) < new Date(w.end), "시작 시각이 종료 시각보다 빨라야 합니다"),
    )
    .max(500),
});

export const GET = handler(async () => {
  const userId = await currentUserId();
  return Response.json({ windows: await getRepo().listAvailability(userId) });
});

/** 가용시간 변경은 재계획 트리거 (§4.5 "캘린더 일정 변경") */
export const PUT = handler(async (req) => {
  const { windows } = await readJson(req, Body);
  const userId = await currentUserId();
  const repo = getRepo();
  const saved = await repo.replaceAvailability(userId, windows);
  return Response.json({ windows: saved, schedule: await replan(repo, userId) });
});
