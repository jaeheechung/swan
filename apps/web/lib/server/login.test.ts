/** Google 로그인 (#261): 설정·시도 쿠키·id_token 확인, 가입 코드와 인원 상한, 세션 (일부는 테스트 DB) */
import { createHash } from "node:crypto";
import { createAccountStore, createPrismaClient, createRepository, NotFoundError } from "@swan/db";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as callback } from "@/app/api/auth/google/callback/route";
import { ATTEMPT_COOKIE, AuthError, checkSignupCode, enter, exchangeLoginCode, loginConfig, parseIdToken, readAttempt, sessionCookie, signupLimit, signupMode, startLogin, tokenHash } from "./login";

const PROD = { NODE_ENV: "production", SWAN_SIGNUP_CODE: "beta-2026-code" };
const CONFIG = { clientId: "cid", clientSecret: "secret", origin: "https://swan.example" };
const now = new Date("2026-12-03T00:00:00Z");
const codeOf = (p: Promise<unknown>) => p.then(() => "OK", (e: unknown) => (e as AuthError).code);
const jwt = (payload: object) => `h.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.s`;
const claims = (nonce: string, over: object = {}) => ({ iss: "https://accounts.google.com", aud: "cid", exp: now.getTime() / 1000 + 60, nonce, sub: "sub-1", email: "Me@Example.com", email_verified: true, ...over });

describe("Google 로그인 (DB 없음)", () => {
  it("설정: 운영은 GOOGLE_REDIRECT_URI의 출처를 쓰고 없으면 꺼짐. 캘린더 암호화 키가 없어도 로그인은 됨", () => {
    const id = { GOOGLE_CLIENT_ID: "a", GOOGLE_CLIENT_SECRET: "b" };
    expect(loginConfig({})).toBeNull();
    expect(loginConfig({ ...id, NODE_ENV: "production" })).toBeNull();
    expect(loginConfig({ ...id, NODE_ENV: "production", GOOGLE_REDIRECT_URI: "https://swan.example/api/calendar/google/callback" })?.origin).toBe("https://swan.example");
    expect(loginConfig({ ...id, NODE_ENV: "development" })?.origin).toBeNull();
  });

  it("시작: 이메일 범위만 요청하고(심사·경고 없음), 시도 쿠키와 PKCE·state·nonce가 주소와 맞는다", () => {
    const { url, cookie } = startLogin(CONFIG, "http://x", { next: "/weeks", code: "beta-2026-code" }, PROD);
    const q = new URL(url).searchParams;
    const a = readAttempt(cookie.slice(`${ATTEMPT_COOKIE}=`.length).split(";")[0])!;
    expect(q.get("scope")).toBe("openid email");
    expect(q.get("redirect_uri")).toBe("https://swan.example/api/auth/google/callback");
    expect([q.get("state"), q.get("nonce"), q.get("code_challenge")]).toEqual([a.state, a.nonce, createHash("sha256").update(a.verifier).digest("base64url")]);
    expect(a).toMatchObject({ next: "/weeks", code: "beta-2026-code" });
    for (const x of ["HttpOnly", "SameSite=Lax", "Secure", "Path=/api/auth/google"]) expect(cookie).toContain(x);
    // 다른 사이트로 돌려보내지 않고, 틀린 코드는 Google에 가기 전에 알림
    expect(readAttempt(startLogin(CONFIG, "http://x", { next: "https://evil.example" }, PROD).cookie.split("=")[1]!.split(";")[0])!.next).toBe("/");
    expect(() => startLogin(CONFIG, "http://x", { code: "wrong" }, PROD)).toThrow(AuthError);
    for (const bad of [null, "", "%%%", Buffer.from("{}").toString("base64url")]) expect(readAttempt(bad)).toBeNull();
  });

  it("id_token: 우리 앱·이번 시도·유효 기간·확인된 이메일이 아니면 거부한다", () => {
    const parse = (over: object) => parseIdToken(jwt(claims("n", over)), "cid", "n", now);
    expect(parse({})).toEqual({ sub: "sub-1", email: "me@example.com" });
    for (const over of [{ aud: "other" }, { nonce: "old" }, { exp: now.getTime() / 1000 }, { iss: "https://evil.example" }, { email_verified: false }, { sub: "" }]) expect(() => parse(over), JSON.stringify(over)).toThrow(AuthError);
    for (const t of [undefined, "", "a.b.c"]) expect(() => parseIdToken(t, "cid", "n", now)).toThrow(AuthError);
  });

  it("code 교환: PKCE verifier를 보내고, 실패하면 GOOGLE_FAILED (비밀값·code는 로그에 없음)", async () => {
    const a = { state: "s".repeat(20), nonce: "n".repeat(20), verifier: "v".repeat(43), next: "/", code: "" };
    const ok = vi.fn(async (_u: unknown, init?: RequestInit) => (void init, Response.json({ id_token: jwt(claims(a.nonce)) })));
    expect(await exchangeLoginCode(CONFIG, "http://x", "code-1", a, now, ok as unknown as typeof fetch)).toMatchObject({ sub: "sub-1" });
    expect(String(ok.mock.calls[0]![1]!.body)).toContain(`code_verifier=${a.verifier}`);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const bad = (async () => Response.json({ error: "invalid_client" }, { status: 401 })) as unknown as typeof fetch;
    expect(await codeOf(exchangeLoginCode(CONFIG, "http://x", "code-1", a, now, bad))).toBe("GOOGLE_FAILED");
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/code-1|secret/);
    log.mockRestore();
  });

  it("가입 코드·상한 설정: 운영에서 코드가 없거나 짧으면 닫고, 상한을 잘못 적으면 닫는다", () => {
    expect(signupMode({ NODE_ENV: "production" })).toBe("closed");
    expect(signupMode({ NODE_ENV: "production", SWAN_SIGNUP_CODE: "short" })).toBe("closed");
    expect(signupMode(PROD)).toBe("code");
    expect(signupMode({ NODE_ENV: "development" })).toBe("open");
    expect(() => checkSignupCode("", PROD)).toThrow(expect.objectContaining({ code: "SIGNUP_REQUIRED" }));
    expect([signupLimit({}), signupLimit({ SWAN_SIGNUP_LIMIT: "50" }), signupLimit({ SWAN_SIGNUP_LIMIT: "50명" })]).toEqual([null, 50, 0]);
  });

  it("세션 쿠키는 HttpOnly·SameSite=Lax, 운영에서는 Secure", () => {
    const c = sessionCookie("t", new Date("2027-01-01T00:00:00Z"), PROD);
    for (const x of ["swan_session=t", "HttpOnly", "SameSite=Lax", "Secure", "Path=/"]) expect(c).toContain(x);
    expect(sessionCookie(null, null, {})).toContain("Max-Age=0");
  });

  describe("콜백: 실패하면 로그인 화면으로 알리고 세션을 만들지 않는다", () => {
    beforeEach(() => {
      vi.stubEnv("GOOGLE_CLIENT_ID", "cid");
      vi.stubEnv("GOOGLE_CLIENT_SECRET", "secret");
      vi.stubEnv("GOOGLE_REDIRECT_URI", "https://swan.example/api/calendar/google/callback");
    });
    afterEach(() => vi.unstubAllEnvs());
    const go = async (query: string, cookie?: string) => {
      const res = await callback(new Request(`https://swan.example/api/auth/google/callback?${query}`, cookie ? { headers: { cookie } } : undefined));
      expect(res.headers.get("set-cookie")).not.toContain("swan_session=");
      return new URL(res.headers.get("location")!);
    };
    it.each(["", "state=x&code=y"])("시도 쿠키가 없음 (%s) → LOGIN_EXPIRED", async (q) => {
      const u = await go(q);
      expect([u.origin, u.pathname, u.searchParams.get("error")]).toEqual(["https://swan.example", "/login", "LOGIN_EXPIRED"]);
    });
    it("state가 다름 → LOGIN_EXPIRED, 사용자가 취소 → LOGIN_CANCELLED (가려던 화면은 유지)", async () => {
      const { url, cookie } = startLogin(CONFIG, "http://x", { next: "/weeks" }, PROD);
      const jar = cookie.split(";")[0]!;
      expect((await go("state=다름&code=y", jar)).searchParams.get("error")).toBe("LOGIN_EXPIRED");
      const u = await go(`state=${new URL(url).searchParams.get("state")}&error=access_denied`, jar);
      expect([u.searchParams.get("error"), u.searchParams.get("next")]).toEqual(["LOGIN_CANCELLED", "/weeks"]);
    });
  });
});

const testDbUrl = process.env["TEST_DATABASE_URL"];

describe.skipIf(!testDbUrl)("가입·로그인·세션 (테스트 DB)", () => {
  const db = createPrismaClient(testDbUrl);
  const store = createAccountStore(db);
  const g = (n: string, email = `${n}@example.com`) => ({ sub: `t-${n}`, email });
  const CODE = "beta-2026-code";

  afterAll(() => db.$disconnect());
  beforeEach(async () => {
    await db.appUser.deleteMany({ where: { google_account: { isNot: null } } });
  });

  it("처음이면 가입 코드가 필요하고, 다음부터는 코드 없이·이메일이 바뀌어도 같은 사람으로 들어온다", async () => {
    expect(await codeOf(enter(store, g("a"), "", now, PROD))).toBe("SIGNUP_REQUIRED");
    expect(await codeOf(enter(store, g("a"), "wrong", now, PROD))).toBe("SIGNUP_CODE");
    const first = await enter(store, g("a"), CODE, now, PROD);
    const again = await enter(store, g("a", "new@example.com"), "", now, { NODE_ENV: "production" }); // 가입이 닫힌 뒤에도
    expect(again.user).toEqual({ user_id: first.user.user_id, email: "new@example.com" });
    expect(await store.sessionUser(tokenHash(first.token), now)).toEqual(again.user);
    // 이메일이 같아도 계정 번호가 다르면 다른 사람
    expect((await enter(store, g("other", "new@example.com"), CODE, now, PROD)).user.user_id).not.toBe(first.user.user_id);
    expect(JSON.stringify(await db.loginSession.findMany())).not.toContain(first.token);
  });

  it("인원 상한 3명: 10명이 동시에 와도 3명만 가입되고, 가입한 사람은 계속 로그인된다", async () => {
    const env = { ...PROD, SWAN_SIGNUP_LIMIT: "3" };
    const codes = await Promise.all(Array.from({ length: 10 }, (_, i) => codeOf(enter(store, g(`u${i}`), CODE, now, env))));
    expect(codes.filter((c) => c === "OK")).toHaveLength(3);
    expect(codes.filter((c) => c === "SIGNUP_FULL")).toHaveLength(7);
    expect(await codeOf(enter(store, g(`u${codes.indexOf("OK")}`), "", now, env))).toBe("OK");
  });

  it("같은 계정으로 동시에 두 번 가입해도 한 사람", async () => {
    const r = await Promise.all([1, 2, 3].map(() => enter(store, g("dup"), CODE, now, PROD)));
    expect(new Set(r.map((x) => x.user.user_id)).size).toBe(1);
    expect(await store.count()).toBe(1);
  });

  it("세션은 30일 뒤·로그아웃 뒤에 쓸 수 없고, 다른 기기 세션은 그대로다", async () => {
    const [a, b] = [await enter(store, g("s"), CODE, now, PROD), await enter(store, g("s"), "", now, PROD)];
    expect(await store.sessionUser(tokenHash(a.token), new Date(now.getTime() + 30 * 86_400_000))).toBeNull();
    await store.endSession(tokenHash(a.token));
    expect(await store.sessionUser(tokenHash(a.token), now)).toBeNull();
    expect(await store.sessionUser(tokenHash(b.token), now)).not.toBeNull();
  });

  it("콜백 성공: 세션 쿠키를 주고 시도 쿠키를 지운 뒤 가려던 화면으로", async () => {
    for (const [k, v] of Object.entries({ ...PROD, DATABASE_URL: testDbUrl!, GOOGLE_CLIENT_ID: "cid", GOOGLE_CLIENT_SECRET: "secret", GOOGLE_REDIRECT_URI: "https://swan.example/api/calendar/google/callback" })) vi.stubEnv(k, v);
    const { url, cookie } = startLogin(CONFIG, "http://x", { next: "/weeks", code: CODE }, PROD);
    const q = new URL(url).searchParams;
    vi.stubGlobal("fetch", async () => Response.json({ id_token: jwt(claims(q.get("nonce")!, { sub: "t-cb", exp: Date.now() / 1000 + 600 })) }));
    try {
      const res = await callback(new Request(`https://swan.example/api/auth/google/callback?code=c&state=${q.get("state")}`, { headers: { cookie: cookie.split(";")[0]! } }));
      expect([res.status, res.headers.get("location")]).toEqual([303, "https://swan.example/weeks"]);
      const set = res.headers.getSetCookie();
      expect(set.find((c) => c.startsWith(ATTEMPT_COOKIE))).toContain("Max-Age=0");
      const token = set.find((c) => c.startsWith("swan_session="))!.slice("swan_session=".length).split(";")[0]!;
      expect(await store.sessionUser(tokenHash(token), new Date())).toMatchObject({ email: "me@example.com" });
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("사용자 A의 과목은 사용자 B에게 보이지도 수정되지도 않는다 (#87)", async () => {
    const repo = createRepository(db);
    const [a, b] = [await enter(store, g("ua"), CODE, now, PROD), await enter(store, g("ub"), CODE, now, PROD)];
    const course = await repo.createCourse(a.user.user_id, { name: "금융공학", exam_date: "2026-12-21" });
    expect(await repo.listCourses(b.user.user_id)).toEqual([]);
    await expect(repo.updateCourse(b.user.user_id, course.course_id, { name: "x" })).rejects.toThrow(NotFoundError);
    await expect(repo.deleteCourse(b.user.user_id, course.course_id)).rejects.toThrow(NotFoundError);
  });
});
