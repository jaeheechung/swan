// F02·F03 외부 AI 아웃풋 붙여넣기: POST /api/courses/:courseId/sources {kind, text}
// 같은 과목+종류를 다시 내면 해석 결과를 교체(#83, 응답의 removed에 지운 수). 지울 것이 있는데 블록·실행 기록이 있으면 409
// (COURSE_HAS_BLOCKS·COURSE_HAS_RECORDS). 원문은 지우지 않음.
// TODO(백엔드 파트): 해석된 챕터·단원·문항을 한 줄씩 확인·수정하는 API 없음 (§11 간접 입력 자료 보완)
import { ExternalSourceKind } from "@swan/db";
import { z } from "zod";
import { handler, PathId, readJson } from "@/lib/server/http";
import { submitExternalSource } from "@/lib/server/planning";
import { currentUserId, getAgent, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// 구현 가정: 붙여넣기 텍스트 최대 100,000자 (§11 LLM 운영·입력 상한 미정)
const Body = z.object({
  kind: ExternalSourceKind,
  text: z.string().trim().min(1, "붙여넣은 텍스트가 비어 있습니다").max(100_000),
});

export const POST = handler(async (req, { params }: { params: Promise<{ courseId: string }> }) => {
  const courseId = PathId.parse((await params).courseId);
  const body = await readJson(req, Body);
  const userId = await currentUserId();
  const result = await submitExternalSource(getRepo(), getAgent(), userId, { course_id: courseId, ...body });
  return Response.json(result, { status: 201 });
});
