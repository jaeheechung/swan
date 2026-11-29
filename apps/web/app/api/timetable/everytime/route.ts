// 에브리타임 시간표 불러오기 (#209): POST /api/timetable/everytime {url: "https://everytime.kr/@…"}
//   → 공개 시간표를 읽어 매주 반복 수업으로 통째로 교체 저장 + 재계획, 응답 {source, slots, schedule}
// 에러: URL 형식 400 EVERYTIME_INVALID_URL · 없는/비공개 시간표 400 EVERYTIME_NOT_FOUND · 에브리타임 응답 실패 502 EVERYTIME_UPSTREAM
// 수업 시간은 학생이 칠한 공부 가능 시간과 따로 저장되고, 재계획 때 날짜로 펼쳐 가용시간에서 뺌 (lib/server/planning.ts)
import { z } from "zod";
import { handler, readJson } from "@/lib/server/http";
import { importEverytimeAndReplan } from "@/lib/server/planning";
import { currentUserId, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const Body = z.object({ url: z.string().trim().min(1, "에브리타임 시간표 URL을 넣어 주세요").max(300) });

export const POST = handler(async (req) => {
  const { url } = await readJson(req, Body);
  const userId = await currentUserId();
  return Response.json(await importEverytimeAndReplan(getRepo(), userId, url));
});
