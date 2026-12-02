// F03 직접 입력한 기출 지우기 (#228): DELETE /api/courses/:courseId/exams/:problemSetId → { exam }
// 계획(블록)·실행 기록이 있는 과목이면 409, 없거나 남의 것이면 404
import { handler, PathId } from "@/lib/server/http";
import { removeCourseExam } from "@/lib/server/planning";
import { currentUserId, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Ctx = { params: Promise<{ courseId: string; problemSetId: string }> };

export const DELETE = handler(async (_req, { params }: Ctx) => {
  const p = await params;
  return Response.json({ exam: await removeCourseExam(getRepo(), await currentUserId(), PathId.parse(p.courseId), PathId.parse(p.problemSetId)) });
});
