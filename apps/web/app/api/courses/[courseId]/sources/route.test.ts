/**
 * POST /api/courses/:courseId/sources — 실라버스 파일 업로드(multipart, #168)와 기존 텍스트 제출.
 * 저장소·에이전트는 테스트 DB와 mock 에이전트로 바꿈(실제 LLM 미호출). 검증에서 거르는 요청은 DB·에이전트를 부르지 않음
 */
import { createMockAgent, type SwanAgent, withValidation } from "@swan/agent";
import { createPrismaClient, createRepository, type Repository } from "@swan/db";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";

const testDbUrl = process.env.TEST_DATABASE_URL;
const OWNER = "owner-sources-route";
const state = vi.hoisted(() => ({ repo: undefined as Repository | undefined, agent: undefined as SwanAgent | undefined, calls: 0 }));

vi.mock("@/lib/server/repo", () => ({
  getRepo: () => {
    if (!state.repo) throw new Error("테스트 DB 없이 저장소를 불렀습니다");
    return state.repo;
  },
  getAgent: () => state.agent,
  getGuardedAgent: () => state.agent,
  currentUserId: async () => OWNER,
}));

const mock = createMockAgent();
state.agent = withValidation({ ...mock, readSyllabus: (...args) => (state.calls++, mock.readSyllabus(...args)) });

const MB = 1024 * 1024;
const file = (name: string, type: string, bytes = 16) => new File([new Uint8Array(bytes).fill(1)], name, { type });
const pdf = (name = "강의계획서.pdf", bytes?: number) => file(name, "application/pdf", bytes);

const call = (courseId: string, body: FormData | object) =>
  POST(
    new Request(`http://localhost/api/courses/${courseId}/sources`, {
      method: "POST",
      ...(body instanceof FormData ? { body } : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    }),
    { params: Promise.resolve({ courseId }) },
  );

const form = (fields: { files?: (File | string)[]; text?: string; exam_scope?: string; kind?: string }) => {
  const f = new FormData();
  for (const x of fields.files ?? []) f.append("files", x);
  for (const key of ["text", "exam_scope", "kind"] as const) if (fields[key] !== undefined) f.append(key, fields[key]);
  return f;
};

type ErrorBody = { error: { code: string; issues?: { path: string; message: string }[] } };

describe("POST /api/courses/:courseId/sources 업로드 검증 (DB 불필요)", () => {
  beforeEach(() => {
    state.calls = 0;
  });

  it.each([
    ["지원하지 않는 형식", { files: [file("계획서.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document")] }, "files.0.mime_type", "PDF·PNG·JPEG·WebP"],
    ["파일 6개", { files: Array.from({ length: 6 }, (_, i) => pdf(`${i}.pdf`)) }, "files", "최대 5개"],
    ["합계 4MB 초과", { files: [pdf("a.pdf", 2 * MB), pdf("b.pdf", 2.1 * MB)] }, "files", "4MB"],
    ["빈 파일", { files: [pdf("빈.pdf", 0)] }, "files.0.size", "빈 파일"],
    ["파일·텍스트 모두 없음", { exam_scope: "기말고사" }, "files", "하나 이상"],
    ["파일 칸에 문자열", { files: ["not-a-file"] }, "files.0", ""],
    ["시험범위 200자 초과", { files: [pdf()], exam_scope: "가".repeat(201) }, "exam_scope", "200자"],
    ["텍스트 5만 자 초과", { text: "가".repeat(50_001) }, "text", "50000자"],
    ["실라버스가 아닌 종류", { files: [pdf()], kind: "PSEUDO_SYLLABUS" }, "kind", "SYLLABUS"],
  ])("%s → 400 VALIDATION, 에이전트를 부르지 않음", async (_name, fields, path, message) => {
    const res = await call("course_x", form(fields));
    expect(res.status).toBe(400);
    const { error } = (await res.json()) as ErrorBody;
    expect(error.code).toBe("VALIDATION");
    expect(error.issues).toEqual(expect.arrayContaining([expect.objectContaining({ path, message: expect.stringContaining(message) })]));
    expect(state.calls).toBe(0);
  });

  it("content-length가 없는(chunked) 큰 본문도 한도까지만 읽고 400 VALIDATION (#232)", async () => {
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent >= 50 * MB) return c.close();
        sent += MB;
        c.enqueue(new Uint8Array(MB));
      },
    });
    const req = new Request("http://localhost/api/courses/course_x/sources", { method: "POST", body, headers: { "content-type": "multipart/form-data; boundary=x" }, duplex: "half" } as RequestInit);
    const res = await POST(req, { params: Promise.resolve({ courseId: "course_x" }) });
    expect(res.status).toBe(400);
    expect(((await res.json()) as ErrorBody).error.code).toBe("VALIDATION");
    expect(sent).toBeLessThan(8 * MB); // 50MB를 다 읽지 않음
    expect(state.calls).toBe(0);
  });

  it("JSON 텍스트 5만 자 초과는 상한 확인·원문 저장 전에 400 VALIDATION (#234)", async () => {
    const req = new Request("http://localhost/api/courses/course_x/sources", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "SYLLABUS", text: "가".repeat(50_001) }) });
    const res = await POST(req, { params: Promise.resolve({ courseId: "course_x" }) });
    expect(res.status).toBe(400);
    expect(((await res.json()) as ErrorBody).error.code).toBe("VALIDATION");
    expect(state.calls).toBe(0);
  });

  it("본문 크기(content-length)가 한도를 넘으면 읽기 전에 400 VALIDATION", async () => {
    const res = await POST(
      new Request("http://localhost/api/courses/course_x/sources", {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=x", "content-length": String(22 * MB) },
        body: "--x--",
      }),
      { params: Promise.resolve({ courseId: "course_x" }) },
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as ErrorBody).error.code).toBe("VALIDATION");
  });
});

describe.skipIf(!testDbUrl)("POST /api/courses/:courseId/sources 제출 (테스트 DB)", () => {
  const db = createPrismaClient(testDbUrl);
  let courseId: string;

  afterAll(() => db.$disconnect());

  beforeEach(async () => {
    const rows = await db.$queryRaw<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
    if (rows.length) await db.$executeRawUnsafe(`TRUNCATE ${rows.map((r) => `"${r.tablename}"`).join(", ")} CASCADE`);
    state.repo = createRepository(db);
    state.calls = 0;
    await state.repo.ensureUser(OWNER, "라우트 테스트");
    courseId = (await state.repo.createCourse(OWNER, { name: "인공지능", exam_date: "2026-12-18", priority_level: "NORMAL" })).course_id;
  });

  it("PDF·PNG·JPEG·WebP 여러 개와 시험범위로 제출하면 201, 단원 저장, warnings 그대로", async () => {
    const files = [pdf(), file("2쪽.png", "image/png"), file("3쪽.jpg", "image/jpeg"), file("4쪽.webp", "image/webp")];
    const res = await call(courseId, form({ files, exam_scope: "3~7주차" }));
    expect(res.status).toBe(201);
    const body = (await res.json()) as { kind: string; units: { unit_id: string }[]; warnings: string[] };
    expect(body.kind).toBe("SYLLABUS");
    expect(body.warnings).toEqual([expect.stringContaining("[mock]")]);
    expect(state.calls).toBe(1);
    const plan = await state.repo!.loadPlanData(OWNER);
    expect(plan.units.map((u) => u.unit_id).sort()).toEqual(body.units.map((u) => u.unit_id).sort());
    expect(await db.externalSourceFile.count()).toBe(4);
  });

  it("기존 JSON 텍스트 제출(실라버스·문제 목록)은 그대로 동작", async () => {
    const syllabus = await call(courseId, { kind: "SYLLABUS", text: "Ch.1 탐색 ..." });
    expect(syllabus.status).toBe(201);
    const problems = await call(courseId, { kind: "RECALL_PROBLEM_LIST", text: "기출 1-3번" });
    expect(problems.status).toBe(201);
    expect(((await problems.json()) as { questions: unknown[] }).questions.length).toBeGreaterThan(0);
    expect(state.calls).toBe(0);
  });
});
