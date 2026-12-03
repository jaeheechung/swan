// F01 과목 등록·조회: GET /api/courses → { courses, exam_start_at: { [course_id]: ISO }, exam_end_at: { [course_id]: ISO } }
//   POST /api/courses {name, exam_date: YYYY-MM-DD, priority_level?, exam_start_at?, exam_end_at?: ISO 8601(시간대 포함) | null}
//   → 201 { course, exam_start_at, exam_end_at: ISO(UTC) | null, replanned, schedule: 재계획했을 때만 새 일정 | null }
// 수정·삭제는 /api/courses/:courseId (PATCH·DELETE)
// 구현 가정(#146): 시험 종료 시각은 학생이 직접 입력하는 선택값(DB 전용, 공통 Course에는 넣지 않음).
//   한국 시각 날짜가 exam_date와 다르거나 그날 0시 이하면 400. 없으면 종료 시각 없이 저장(예시 시각을 채우지 않음)
// 구현 가정(#146): 종료 시각을 넣어 등록하고 사용자의 어느 과목에든 블록이 있으면 PATCH와 같이 재계획 (createCourseAndReplan)
// #264: 새 과목으로 에브리타임 수업이 바쁜 시간인 기간이 달라질 때도 같은 조건으로 재계획
import { CourseCreate } from "@swan/db";
import { handler, readJson } from "@/lib/server/http";
import { createCourseAndReplan } from "@/lib/server/planning";
import { currentUserId, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = handler(async () => {
  const userId = await currentUserId();
  const repo = getRepo();
  const [courses, examStarts, examEnds] = await Promise.all([repo.listCourses(userId), repo.listExamStarts(userId), repo.listExamEnds(userId)]);
  return Response.json({ courses, exam_start_at: examStarts, exam_end_at: examEnds });
});

/** course_id는 코드가 부여. 과목 중요도는 사용자가 직접 정함 (외부 AI가 대신 확정하지 않음) */
export const POST = handler(async (req) => {
  const input = await readJson(req, CourseCreate);
  const userId = await currentUserId();
  return Response.json(await createCourseAndReplan(getRepo(), userId, input), { status: 201 });
});
