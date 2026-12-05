/** /api/courses 시험 종료 시각 (#146) — 저장·다시 조회·수정·지우기와 입력 검증. 테스트 DB 사용 */
import { createPrismaClient, createRepository, type Repository } from "@swan/db";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PATCH } from "./[courseId]/route";
import { GET, POST } from "./route";

const testDbUrl = process.env.TEST_DATABASE_URL;
const OWNER = "owner-courses-route";
const state = vi.hoisted(() => ({ repo: undefined as Repository | undefined }));

vi.mock("@/lib/server/repo", () => ({
  getRepo: () => {
    if (!state.repo) throw new Error("테스트 DB 없이 저장소를 불렀습니다");
    return state.repo;
  },
  currentUserId: async () => OWNER,
}));

const json = (method: string, body: unknown) =>
  new Request("http://localhost/api/courses", { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const ctx = (courseId: string) => ({ params: Promise.resolve({ courseId }) });
const AI = { name: "인공지능", exam_date: "2026-12-14" };

describe.skipIf(!testDbUrl)("과목 API 시험 종료 시각 (#146)", () => {
  const db = createPrismaClient(testDbUrl);
  const repo = createRepository(db);
  state.repo = repo;

  afterAll(() => db.$disconnect());
  beforeEach(async () => {
    await repo.ensureUser(OWNER, "과목 라우트");
    await repo.resetUserData(OWNER);
  });

  const create = async (body: unknown) => {
    const res = await POST(json("POST", body), undefined as never);
    return { status: res.status, body: (await res.json()) as { course: { course_id: string }; exam_end_at: string | null; error?: unknown } };
  };

  it("등록(201) → 다시 조회 → 수정 → null로 지우기. 종료 시각 없이 등록한 과목은 조회 맵에 없다", async () => {
    const created = await create({ ...AI, exam_end_at: "2026-12-14T15:15:00+09:00" });
    expect(created.status).toBe(201);
    expect(created.body.exam_end_at).toBe("2026-12-14T06:15:00.000Z");
    // 블록이 없으면 종료 시각을 넣어 등록해도 재계획하지 않음 (재계획하는 경우는 planning.test.ts)
    expect(created.body).toMatchObject({ replanned: false, schedule: null });
    const id = created.body.course.course_id;
    expect(Object.keys(created.body.course).sort()).toEqual(["course_id", "exam_date", "name", "priority_level"]);
    const plain = await create({ name: "미적분", exam_date: "2026-12-16" });
    expect(plain.body.exam_end_at).toBeNull();

    const listed = (await (await GET(new Request("http://localhost"), undefined as never)).json()) as { courses: unknown[]; exam_end_at: Record<string, string> };
    expect(listed.courses).toHaveLength(2);
    expect(listed.exam_end_at).toEqual({ [id]: "2026-12-14T06:15:00.000Z" });

    const patched = await PATCH(json("PATCH", { exam_end_at: "2026-12-14T16:30:00+09:00" }), ctx(id));
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ exam_end_at: "2026-12-14T07:30:00.000Z", replanned: false });

    const cleared = await PATCH(json("PATCH", { exam_end_at: null }), ctx(id));
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toMatchObject({ exam_end_at: null });
    expect(await repo.listExamEnds(OWNER)).toEqual({});
  });

  it("시험 시작–종료 시각을 저장·조회·수정하고, 종료를 지우면 시작도 지워진다. 시작만 있거나 순서가 틀리면 400 (#146)", async () => {
    const at = (hm: string, day = "14") => `2026-12-${day}T${hm}:00+09:00`;
    const ok = await create({ ...AI, exam_start_at: at("13:45"), exam_end_at: at("15:15") });
    expect(ok.status).toBe(201);
    const id = ok.body.course.course_id;
    const list = async () => (await (await GET(new Request("http://localhost"), undefined as never)).json()) as { exam_start_at: Record<string, string>; exam_end_at: Record<string, string> };
    expect((await list()).exam_start_at[id]).toBe("2026-12-14T04:45:00.000Z");
    // 시험일과 시각을 함께 옮김
    const moved = await PATCH(json("PATCH", { exam_date: "2026-12-16", exam_start_at: at("13:45", "16"), exam_end_at: at("15:15", "16") }), ctx(id));
    expect(await moved.json()).toMatchObject({ exam_start_at: "2026-12-16T04:45:00.000Z", exam_end_at: "2026-12-16T06:15:00.000Z" });
    expect((await PATCH(json("PATCH", { exam_start_at: at("15:15", "16") }), ctx(id))).status).toBe(400);
    expect(await (await PATCH(json("PATCH", { exam_end_at: null }), ctx(id))).json()).toMatchObject({ exam_start_at: null, exam_end_at: null });
    for (const t of [{ exam_start_at: at("13:45") }, { exam_start_at: at("15:15"), exam_end_at: at("13:45") }, { exam_start_at: at("23:00", "13"), exam_end_at: at("15:15") }]) {
      expect((await create({ ...AI, ...t })).status, JSON.stringify(t)).toBe(400);
    }
  });

  it("먼 미래 시험일(오타)은 등록·수정 모두 400이고 저장하지 않는다 (#233)", async () => {
    const before = ((await (await GET(new Request("http://localhost"), undefined as never)).json()) as { courses: unknown[] }).courses;
    for (const exam_date of ["2999-12-14", "9999-12-31"]) {
      const r = await create({ ...AI, exam_date });
      expect(r.status, exam_date).toBe(400);
      expect(JSON.stringify(r.body.error)).toContain("시험일은");
    }
    const ok = await create(AI);
    expect((await PATCH(json("PATCH", { exam_date: "2999-12-14" }), ctx(ok.body.course.course_id))).status).toBe(400);
    const after = ((await (await GET(new Request("http://localhost"), undefined as never)).json()) as { courses: { exam_date: string }[] }).courses;
    expect(after).toHaveLength(before.length + 1);
    expect(after.some((c) => c.exam_date.startsWith("2999"))).toBe(false);
  });

  it("100자를 넘는 과목명은 등록·수정 모두 400이고 저장하지 않는다. 100자(앞뒤 공백 제외)는 통과 (#278)", async () => {
    const long = "가".repeat(101);
    expect((await create({ ...AI, name: long })).status).toBe(400);
    expect((await create({ ...AI, name: "가".repeat(50_000) })).status).toBe(400);
    const ok = await create({ ...AI, name: `  ${"나".repeat(100)}  ` });
    expect(ok.status).toBe(201);
    expect((ok.body.course as { name?: string }).name).toBe("나".repeat(100));
    const id = ok.body.course.course_id;
    expect((await PATCH(json("PATCH", { name: long }), ctx(id))).status).toBe(400);
    const courses = ((await (await GET(new Request("http://localhost"), undefined as never)).json()) as { courses: { name: string }[] }).courses;
    expect(courses.some((c) => c.name.length > 100)).toBe(false);
  });

  it("없는 날짜·시간대 없음·형식 오류·시험일과 다른 날(KST)·0시는 400이고 저장하지 않는다", async () => {
    for (const exam_end_at of [
      "2026-02-30T10:00:00+09:00",
      "2026-12-14T25:00:00+09:00",
      "2026-12-14T15:15:00",
      "15:15",
      "2026-12-15T09:00:00+09:00",
      "2026-12-14T15:00:00Z", // KST 12-15 00:00
      "2026-12-14T00:00:00+09:00",
    ]) {
      expect((await create({ ...AI, exam_end_at })).status, exam_end_at).toBe(400);
    }
    expect(await repo.listCourses(OWNER)).toEqual([]);

    const ok = await create({ ...AI, exam_end_at: "2026-12-14T11:15:00+09:00" });
    const id = ok.body.course.course_id;
    expect((await PATCH(json("PATCH", { exam_end_at: "2026-12-13T11:15:00+09:00" }), ctx(id))).status).toBe(400);
    // 시험일만 바꾸면 저장된 종료 시각과 날짜가 어긋나 400 — 함께 보내면 통과
    expect((await PATCH(json("PATCH", { exam_date: "2026-12-15" }), ctx(id))).status).toBe(400);
    expect((await PATCH(json("PATCH", { exam_date: "2026-12-15", exam_end_at: "2026-12-15T11:15:00+09:00" }), ctx(id))).status).toBe(200);
    expect(await repo.listExamEnds(OWNER)).toEqual({ [id]: "2026-12-15T02:15:00.000Z" });
  });
});
