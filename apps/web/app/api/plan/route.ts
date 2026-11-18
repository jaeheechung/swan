// F04 최초 계획: POST /api/plan {course_ids?} → 블록 구성(LLM) → 저장 → 재계획(코드)
import { z } from "zod";
import { handler, readJson } from "@/lib/server/http";
import { buildInitialPlan } from "@/lib/server/planning";
import { currentUserId, getAgent, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const Body = z.object({ course_ids: z.array(z.string().min(1)).max(50).optional() });

export const POST = handler(async (req) => {
  const { course_ids } = await readJson(req, Body);
  const userId = await currentUserId();
  return Response.json({ schedule: await buildInitialPlan(getRepo(), getAgent(), userId, course_ids) }, { status: 201 });
});
