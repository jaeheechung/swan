// F02 저장된 학습범위 조회 (#229): GET /api/courses/:courseId/scope → { chapters, units, problemSets, questions }
// 계획 만들기 2단계를 다시 열어도 해석 결과를 보고 고칠 수 있게 함. 다른 사용자의 과목이면 404
import { handler, PathId } from "@/lib/server/http";
import { getCourseScope } from "@/lib/server/planning";
import { currentUserId, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Ctx = { params: Promise<{ courseId: string }> };

export const GET = handler(async (_req, { params }: Ctx) => {
  const courseId = PathId.parse((await params).courseId);
  return Response.json(await getCourseScope(getRepo(), await currentUserId(), courseId));
});
