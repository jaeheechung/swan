// F01 과목 등록·조회: GET /api/courses → { courses, exam_end_at: { [course_id]: ISO } }
//   POST /api/courses {name, exam_date: YYYY-MM-DD, priority_level?, exam_end_at?: ISO 8601(시간대 포함) | null}
//   → 201 { course, exam_end_at: ISO(UTC) | null }
// 수정·삭제는 /api/courses/:courseId (PATCH·DELETE)
// 구현 가정(#146): 시험 종료 시각은 학생이 직접 입력하는 선택값(DB 전용, 공통 Course에는 넣지 않음).
//   한국 시각 날짜가 exam_date와 다르거나 그날 0시 이하면 400. 없으면 종료 시각 없이 저장(예시 시각을 채우지 않음)
import { CourseCreate } from "@swan/db";
import { handler, readJson } from "@/lib/server/http";
import { currentUserId, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = handler(async () => {
  const userId = await currentUserId();
  const repo = getRepo();
  const [courses, examEnds] = await Promise.all([repo.listCourses(userId), repo.listExamEnds(userId)]);
  return Response.json({ courses, exam_end_at: examEnds });
});

/** course_id는 코드가 부여. 과목 중요도는 사용자가 직접 정함 (외부 AI가 대신 확정하지 않음) */
export const POST = handler(async (req) => {
  const input = await readJson(req, CourseCreate);
  const userId = await currentUserId();
  const course = await getRepo().createCourse(userId, input);
  // 저장된 값(같은 순간의 UTC ISO)으로 응답 — 입력 문자열을 그대로 돌려주지 않음
  const exam_end_at = input.exam_end_at ? new Date(input.exam_end_at).toISOString() : null;
  return Response.json({ course, exam_end_at }, { status: 201 });
});
