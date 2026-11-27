/** /api/availability/unavailable (#145) — 저장·다시 조회·수정·삭제와 입력 검증. 테스트 DB 사용 */
import { createPrismaClient, createRepository, type Repository } from "@swan/db";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DELETE, PATCH } from "./[unavailableId]/route";
import { GET, POST } from "./route";

const testDbUrl = process.env.TEST_DATABASE_URL;
const OWNER = "owner-unavailable-route";
const state = vi.hoisted(() => ({ repo: undefined as Repository | undefined }));

vi.mock("@/lib/server/repo", () => ({
  getRepo: () => {
    if (!state.repo) throw new Error("테스트 DB 없이 저장소를 불렀습니다");
    return state.repo;
  },
  currentUserId: async () => OWNER,
}));

const json = (method: string, body: unknown) =>
  new Request("http://localhost/api/availability/unavailable", { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const ctx = (unavailableId: string) => ({ params: Promise.resolve({ unavailableId }) });
const WED = { start: "2026-12-09T19:00:00+09:00", end: "2026-12-09T20:00:00+09:00" };

describe.skipIf(!testDbUrl)("날짜별 수동 불가 구간 API (#145)", () => {
  const db = createPrismaClient(testDbUrl);
  const repo = createRepository(db);
  state.repo = repo;

  afterAll(() => db.$disconnect());
  beforeEach(async () => {
    await repo.ensureUser(OWNER, "불가 구간 라우트");
    await repo.resetUserData(OWNER);
  });

  it("추가(201) → 다시 조회 → 수정 → 삭제, 응답에 재계획한 일정이 함께 온다", async () => {
    const created = await POST(json("POST", WED), undefined as never);
    expect(created.status).toBe(201);
    const { unavailable, schedule } = (await created.json()) as { unavailable: { unavailable_id: string; start: string }; schedule: unknown };
    expect(unavailable.start).toBe("2026-12-09T10:00:00.000Z");
    expect(schedule).toBeDefined();

    const listed = (await (await GET(new Request("http://localhost"), undefined as never)).json()) as { unavailable: unknown[] };
    expect(listed.unavailable).toEqual([unavailable]);

    const patched = await PATCH(json("PATCH", { ...WED, end: "2026-12-09T19:30:00+09:00" }), ctx(unavailable.unavailable_id));
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as { unavailable: { end: string } }).unavailable.end).toBe("2026-12-09T10:30:00.000Z");

    const deleted = await DELETE(new Request("http://localhost", { method: "DELETE" }), ctx(unavailable.unavailable_id));
    expect(deleted.status).toBe(200);
    expect(await repo.listManualUnavailable(OWNER)).toEqual([]);
  });

  it("시작이 종료보다 늦거나 시간대가 없으면 400, 없는 구간 수정·삭제는 404", async () => {
    expect((await POST(json("POST", { start: WED.end, end: WED.start }), undefined as never)).status).toBe(400);
    expect((await POST(json("POST", { start: "2026-12-09T19:00:00", end: "2026-12-09T20:00:00" }), undefined as never)).status).toBe(400);
    expect((await PATCH(json("PATCH", WED), ctx("unav_missing"))).status).toBe(404);
    expect((await DELETE(new Request("http://localhost", { method: "DELETE" }), ctx("unav_missing"))).status).toBe(404);
    expect(await repo.listManualUnavailable(OWNER)).toEqual([]);
  });
});
