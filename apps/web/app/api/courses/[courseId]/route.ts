// F01 과목 수정·삭제: PATCH /api/courses/:courseId {name?, exam_date?, priority_level?, exam_start_at?, exam_end_at?: ISO | null}
//   → { course, exam_start_at, exam_end_at, replanned, schedule } / DELETE /api/courses/:courseId → { course, replanned, schedule }
// (DELETE의 course는 지운 과목)
// 시험일·중요도가 실제로 바뀌고 그 과목에 블록이 있으면 재계획, 이름만 바꾸면 재계획 없음(배정 ID 그대로)
// 단 이름·시험일 변경이나 삭제로 에브리타임 수업이 바쁜 시간인 기간이 달라지면(#264) 어느 과목에든 블록이 있을 때 재계획
// 시험 종료 시각(#146)이 바뀌면 사용자의 어느 과목에든 블록이 있을 때 재계획 (시험일 공용 가용시간이 바뀜)
// 구현 가정: 보낸 필드만 수정(기본값 미적용), 빈 본문·알 수 없는 키·null은 400 (CourseUpdate). exam_start_at·exam_end_at만 null 허용(지우기).
//   종료 시각의 한국 시각 날짜가 (바뀐) 시험일과 다르면 400 — 시험일만 바꿀 때 저장된 종료 시각이 어긋나도 400
// 구현 가정(#146): 종료 시각이 있던 과목을 지우면 다른 과목에 블록이 있을 때 재계획 (비워 둔 시험일 시간을 다시 씀)
// 구현 가정(이슈 #80 제안): 블록·실행 기록이 없는 과목만 삭제 — 실행 기록이 있으면 409 COURSE_HAS_RECORDS,
//   블록만 있으면 409 COURSE_HAS_BLOCKS. 나중에 소프트 삭제로 전환 가능
import { CourseUpdate } from "@swan/db";
import { handler, PathId, readJson } from "@/lib/server/http";
import { deleteCourse, updateCourseAndReplan } from "@/lib/server/planning";
import { currentUserId, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Ctx = { params: Promise<{ courseId: string }> };

// 같은 본문을 반복해도 결과가 같으므로(멱등) request_id는 받지 않음 (DELETE 두 번째는 404)
export const PATCH = handler(async (req, { params }: Ctx) => {
  const courseId = PathId.parse((await params).courseId);
  const body = await readJson(req, CourseUpdate);
  const userId = await currentUserId();
  return Response.json(await updateCourseAndReplan(getRepo(), userId, courseId, body));
});

export const DELETE = handler(async (_req, { params }: Ctx) => {
  const courseId = PathId.parse((await params).courseId);
  const userId = await currentUserId();
  return Response.json(await deleteCourse(getRepo(), userId, courseId));
});
