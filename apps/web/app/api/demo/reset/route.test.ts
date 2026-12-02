/**
 * POST /api/demo/reset — 개발 환경 전용 (#87). 운영 빌드에서는 SWAN_ALLOW_DEMO_RESET=1이 없으면 404이고 저장소를 부르지 않음.
 * 저장소는 가짜로 바꿈 (DB 불필요)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";

const state = vi.hoisted(() => ({ resets: [] as string[] }));

vi.mock("@/lib/server/repo", () => ({
  getRepo: () => ({ resetUserData: async (userId: string) => void state.resets.push(userId) }),
  currentUserId: async () => "owner-demo-reset",
}));

const call = () => POST(new Request("http://localhost/api/demo/reset", { method: "POST" }), undefined);

describe("POST /api/demo/reset (#87 개발 환경 전용)", () => {
  beforeEach(() => {
    state.resets = [];
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("개발 환경에서는 현재 사용자의 데이터를 지운다", async () => {
    vi.stubEnv("NODE_ENV", "development");
    const res = await call();
    expect(res.status).toBe(200);
    expect(state.resets).toEqual(["owner-demo-reset"]);
  });

  it("운영 빌드에서는 404이고 아무것도 지우지 않는다", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SWAN_ALLOW_DEMO_RESET", "");
    const res = await call();
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("NOT_FOUND");
    expect(state.resets).toEqual([]);
  });

  it("운영 빌드라도 SWAN_ALLOW_DEMO_RESET=1이면 명시적으로 허용한다", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SWAN_ALLOW_DEMO_RESET", "1");
    const res = await call();
    expect(res.status).toBe(200);
    expect(state.resets).toEqual(["owner-demo-reset"]);
  });
});
