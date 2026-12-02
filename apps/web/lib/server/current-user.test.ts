/** 현재 사용자 (#87): 운영에서 세션이 없으면 데모 사용자로 넘어가지 않고 401. next/headers만 흉내 냄 (테스트 DB) */
import { createAccountStore, createPrismaClient, DEMO_USER_ID } from "@swan/db";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const jar = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => (jar.token === undefined ? undefined : { value: jar.token }) }) }));

const testDbUrl = process.env["TEST_DATABASE_URL"];

describe.skipIf(!testDbUrl)("currentUserId (테스트 DB)", () => {
  const db = createPrismaClient(testDbUrl);
  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv("DATABASE_URL", testDbUrl!);
    jar.token = undefined;
    await db.appUser.deleteMany({ where: { credential: { login_id: "t87_me" } } });
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(() => db.$disconnect());

  it("운영: 쿠키가 없거나 가짜면 401, 진짜 세션이면 그 사용자", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const { currentUserId } = await import("./repo");
    const { toErrorResponse } = await import("./http");
    const { signup } = await import("./login");
    for (const token of [undefined, "", "fake"]) {
      jar.token = token;
      const e = await currentUserId().catch((x: unknown) => x);
      expect(toErrorResponse(e).status, String(token)).toBe(401);
    }
    const r = await signup(createAccountStore(db), { login_id: "t87_me", password: "correct-horse", code: "beta-2026-code" }, new Date(), { NODE_ENV: "production", SWAN_SIGNUP_CODE: "beta-2026-code" });
    jar.token = r.token;
    expect(await currentUserId()).toBe(r.user.user_id);
  });

  it("로컬 개발: 쿠키가 없으면 데모 사용자, SWAN_REQUIRE_LOGIN=1이면 401", async () => {
    vi.stubEnv("NODE_ENV", "development");
    const { currentUserId } = await import("./repo");
    expect(await currentUserId()).toBe(DEMO_USER_ID);
    vi.stubEnv("SWAN_REQUIRE_LOGIN", "1");
    await expect(currentUserId()).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  });
});
