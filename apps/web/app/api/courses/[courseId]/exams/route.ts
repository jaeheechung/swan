// F03 기출 이름 직접 입력 (#228): GET /api/courses/:courseId/exams → { exams }
//  POST {name, minutes?} → { exam } — 기출 한 회분을 과목 전체 중단원에 연결된 문항으로 저장하고 기출로 지정(LLM 없음)
//  학습범위가 없으면 409, 계획(블록)·실행 기록이 있는 과목이면 409 COURSE_HAS_BLOCKS·COURSE_HAS_RECORDS
import { z } from "zod";
import { handler, PathId, readJson } from "@/lib/server/http";
import { addCourseExam, EXAM_MAX_MINUTES, listCourseExams } from "@/lib/server/planning";
import { currentUserId, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Ctx = { params: Promise<{ courseId: string }> };

const Body = z
  .object({
    name: z.string().trim().min(1, "기출 이름을 적어 주세요").max(100, "기출 이름은 100자 이하로 적어 주세요"),
    minutes: z.number().int().min(10).max(EXAM_MAX_MINUTES, `예상 시간은 ${EXAM_MAX_MINUTES}분 이하로 적어 주세요`).multipleOf(10, "예상 시간은 10분 단위로 적어 주세요").optional(),
  })
  .strict();

export const GET = handler(async (_req, { params }: Ctx) => {
  const courseId = PathId.parse((await params).courseId);
  return Response.json({ exams: await listCourseExams(getRepo(), await currentUserId(), courseId) });
});

export const POST = handler(async (req, { params }: Ctx) => {
  const courseId = PathId.parse((await params).courseId);
  const body = await readJson(req, Body);
  return Response.json({ exam: await addCourseExam(getRepo(), await currentUserId(), courseId, body) }, { status: 201 });
});
