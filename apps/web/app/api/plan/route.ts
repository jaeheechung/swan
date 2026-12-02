// GET /api/plan → { ready: Course[], needs_scope: Course[] } (#214): 지금 계획을 만들 수 있는 과목 / 학습범위가 없어 못 만드는 과목
// F04 최초 계획: POST /api/plan {course_ids?, intensity?} → 블록 구성(LLM) → 저장 → 재계획(코드)
// intensity(#113): "FOCUSED"(핵심 위주) | "STANDARD"(기본) | "REINFORCED"(반복 강화). 생략하면 STANDARD (기존 클라이언트 호환).
//   구현 가정(#109 결정 전): 이번 요청의 대상 과목 전체에 같은 값, 저장하지 않음. 그 밖의 값은 400 VALIDATION (path "intensity")
// TODO(프론트 파트): S01 강도 선택 UI는 #115
import { StudyIntensity } from "@swan/agent";
import { z } from "zod";
import { handler, readJson } from "@/lib/server/http";
import { buildInitialPlan, planTargets } from "@/lib/server/planning";
import { currentUserId, getGuardedAgent, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
// LLM(Gemini)을 부르므로 실행 시간 상한을 늘림 (#85).
// 구현 가정: Vercel Fluid compute 기본 플랜 상한 300초 — 파일 해석 90초 × (1회 + 재시도 1회) + DB 여유
export const maxDuration = 300;

const Body = z.object({
  course_ids: z.array(z.string().min(1)).max(50).optional(),
  intensity: z.enum(StudyIntensity.options, { error: `학습 강도는 ${StudyIntensity.options.join(", ")} 중 하나여야 합니다` }).optional(),
});

export const GET = handler(async () => Response.json(planTargets(await getRepo().loadPlanData(await currentUserId()))));

export const POST = handler(async (req) => {
  const { course_ids, intensity } = await readJson(req, Body);
  const userId = await currentUserId();
  return Response.json({ schedule: await buildInitialPlan(getRepo(), getGuardedAgent(userId), userId, course_ids, new Date(), { intensity }) }, { status: 201 });
});
