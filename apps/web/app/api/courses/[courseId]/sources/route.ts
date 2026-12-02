// F02·F03 학습 자료 제출: POST /api/courses/:courseId/sources
//  - application/json {kind, text}: 외부 AI 아웃풋 붙여넣기 (짭라버스·문제 목록, 그리고 실라버스 텍스트)
//  - multipart/form-data (#168): 실제 실라버스 파일 업로드 → 서비스 LLM이 직접 읽음(agent.readSyllabus).
//    필드: files(파일 여러 개, PDF·PNG·JPEG·WebP) · text(선택, 붙여넣은 계획서) · exam_scope(선택, 시험범위 한 줄) ·
//    kind(선택, 보내면 SYLLABUS만). 응답 형식은 텍스트 제출과 같음(warnings 포함)
// 같은 과목+종류를 다시 내면 해석 결과를 교체(#83, 응답의 removed에 지운 수). 지울 것이 있는데 블록·실행 기록이 있으면 409
// (COURSE_HAS_BLOCKS·COURSE_HAS_RECORDS). 원문은 지우지 않음(업로드는 파일 이름·형식·크기·해시만 보관).
// TODO(백엔드 파트): 해석된 챕터·단원·문항을 한 줄씩 확인·수정하는 API 없음 (§11 간접 입력 자료 보완)
import { SYLLABUS_INPUT_LIMITS, SyllabusFileMime } from "@swan/agent";
import { ExternalSourceKind } from "@swan/db";
import { z } from "zod";
import { BadRequestError, handler, PathId, readJson } from "@/lib/server/http";
import { submitExternalSource, submitSyllabusUpload } from "@/lib/server/planning";
import { currentUserId, getGuardedAgent, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
// LLM(Gemini)을 부르므로 실행 시간 상한을 늘림 (#85).
// 구현 가정: Vercel Fluid compute 기본 플랜 상한 300초 — 파일 해석 90초 × (1회 + 재시도 1회) + DB 여유
export const maxDuration = 300;

// 구현 가정: 붙여넣기 텍스트 상한은 에이전트와 같은 값(5만 자) — 고칠 수 없는 입력은 상한 확인(429)·원문 저장보다 먼저 400 (#234)
const Body = z.object({
  kind: ExternalSourceKind,
  text: z.string().trim().min(1, "붙여넣은 텍스트가 비어 있습니다").max(SYLLABUS_INPUT_LIMITS.maxTextChars, `텍스트는 ${SYLLABUS_INPUT_LIMITS.maxTextChars}자 이하여야 합니다. 시험범위에 필요한 부분만 남겨 주세요`),
});

// 업로드 제한은 에이전트와 같은 값(SYLLABUS_INPUT_LIMITS, 구현 가정 #166): 최대 5개·합계 4MB, 텍스트 5만 자, 시험범위 200자
const L = SYLLABUS_INPUT_LIMITS;
const MB = 1024 * 1024;
// 구현 가정(#232): 본문 전체 = 파일 합계 한도 + 0.4MB(텍스트 5만 자 ≈ 0.15MB·시험범위·multipart 경계). Vercel 요청 본문 상한(4.5MB)보다
// 작아야 플랫폼의 413이 아니라 우리 에러 형식으로 알릴 수 있음
const MAX_UPLOAD_BODY_BYTES = L.maxTotalBytes + Math.floor(0.4 * MB);

const UploadFile = z.object({
  name: z.string(),
  mime_type: z.enum(SyllabusFileMime.options, "PDF·PNG·JPEG·WebP 파일만 올릴 수 있습니다"),
  size: z.number().int().positive("빈 파일입니다"),
  file: z.instanceof(File),
});
const Upload = z
  .object({
    kind: z.literal("SYLLABUS", "파일 업로드는 실라버스(SYLLABUS)만 받습니다. 짭라버스·문제 목록은 텍스트로 제출하세요").default("SYLLABUS"),
    files: z
      .array(UploadFile)
      .max(L.maxFiles, `파일은 최대 ${L.maxFiles}개까지 올릴 수 있습니다`)
      .refine((fs) => fs.reduce((sum, f) => sum + f.size, 0) <= L.maxTotalBytes, `파일 크기 합계가 ${L.maxTotalBytes / MB}MB를 넘습니다`),
    text: z.string().trim().max(L.maxTextChars, `텍스트는 ${L.maxTextChars}자 이하로 넣어 주세요`).optional(),
    exam_scope: z.string().trim().max(L.maxScopeChars, `시험범위는 ${L.maxScopeChars}자 이하로 적어 주세요`).optional(),
  })
  .refine((v) => v.files.length > 0 || !!v.text, { message: "실라버스 파일이나 텍스트를 하나 이상 넣어 주세요", path: ["files"] });

const tooLarge = () =>
  new z.ZodError([{ code: "custom", path: ["files"], message: `파일 크기 합계가 ${L.maxTotalBytes / MB}MB를 넘습니다`, input: undefined }]);

/** 본문을 max바이트까지만 읽음. content-length가 없거나(chunked) 틀려도 메모리에 무제한으로 쌓지 않음 (#232) */
async function readBody(req: Request, max: number): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = req.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** multipart 본문을 읽어 검증. 문자열 필드는 첫 값만, 빈 문자열은 없는 것으로 봄 */
async function readUpload(req: Request) {
  if (Number(req.headers.get("content-length") ?? 0) > MAX_UPLOAD_BODY_BYTES) throw tooLarge();
  // 크기 초과는 그대로, 업로드 중 연결이 끊긴 것 같은 읽기 실패는 400으로
  const body = await readBody(req, MAX_UPLOAD_BODY_BYTES).catch((e: unknown) => {
    throw e instanceof z.ZodError ? e : new BadRequestError("요청 본문을 끝까지 받지 못했습니다. 다시 올려 주세요");
  });
  let form: FormData;
  try {
    form = await new Response(body, { headers: { "content-type": req.headers.get("content-type") ?? "" } }).formData();
  } catch {
    throw new BadRequestError("요청 본문이 올바른 multipart/form-data가 아닙니다");
  }
  const field = (key: string) => {
    const v = form.get(key);
    return typeof v === "string" && v.trim() ? v : undefined;
  };
  const upload = Upload.parse({
    kind: field("kind"),
    // 파일이 아닌 값(문자열)이 섞이면 instanceof(File)에서 VALIDATION
    files: form.getAll("files").map((f) => (f instanceof File ? { name: f.name, mime_type: f.type, size: f.size, file: f } : f)),
    text: field("text"),
    exam_scope: field("exam_scope"),
  });
  const files = await Promise.all(
    upload.files.map(async (f) => ({ name: f.name, mime_type: f.mime_type, data: new Uint8Array(await f.file.arrayBuffer()) })),
  );
  return { files, text: upload.text, exam_scope: upload.exam_scope };
}

export const POST = handler(async (req, { params }: { params: Promise<{ courseId: string }> }) => {
  const courseId = PathId.parse((await params).courseId);
  if (req.headers.get("content-type")?.toLowerCase().startsWith("multipart/form-data")) {
    const upload = await readUpload(req);
    const userId = await currentUserId();
    const result = await submitSyllabusUpload(getRepo(), getGuardedAgent(userId), userId, { course_id: courseId, ...upload });
    return Response.json(result, { status: 201 });
  }
  const body = await readJson(req, Body);
  const userId = await currentUserId();
  const result = await submitExternalSource(getRepo(), getGuardedAgent(userId), userId, { course_id: courseId, ...body });
  return Response.json(result, { status: 201 });
});
