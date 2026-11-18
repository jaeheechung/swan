// F01 과목 등록·조회: GET /api/courses, POST /api/courses {name, exam_date: YYYY-MM-DD, priority_level?}
// TODO(백엔드 파트): 과목 수정·삭제 API 없음 (시험일·중요도 변경은 재계획 트리거가 되어야 함)
import { CourseInput } from "@swan/contracts";
import { handler, readJson } from "@/lib/server/http";
import { currentUserId, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = handler(async () => {
  const userId = await currentUserId();
  return Response.json({ courses: await getRepo().listCourses(userId) });
});

/** course_id는 코드가 부여. 과목 중요도는 사용자가 직접 정함 (외부 AI가 대신 확정하지 않음) */
export const POST = handler(async (req) => {
  const input = await readJson(req, CourseInput);
  const userId = await currentUserId();
  return Response.json({ course: await getRepo().createCourse(userId, input) }, { status: 201 });
});
