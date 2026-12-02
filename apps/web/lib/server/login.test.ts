/** 가입·로그인 (#87): 비밀번호 해시, 가입 코드, 실패 잠금, 세션 (테스트 DB) */
import { createAccountStore, createPrismaClient, createRepository, LoginIdTakenError, NotFoundError } from "@swan/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { AuthError, login, LOGIN_RULES, sessionCookie, signup, SignupBody, signupMode, tokenHash } from "./login";
import { hashPassword, verifyPassword } from "./password";

describe("비밀번호·쿠키·가입 상태 (DB 없음)", () => {
  it("같은 비밀번호도 해시가 다르고, 맞는 비밀번호만 통과한다", async () => {
    const [a, b] = await Promise.all([hashPassword("비밀번호 1234"), hashPassword("비밀번호 1234")]);
    expect(a).not.toBe(b);
    expect(a).not.toContain("1234");
    expect(await verifyPassword("비밀번호 1234", a)).toBe(true);
    expect(await verifyPassword("비밀번호 1235", a)).toBe(false);
    expect(await verifyPassword("x", "알 수 없는 형식")).toBe(false);
  });

  it("쿠키는 HttpOnly·SameSite=Lax, 운영에서는 Secure", () => {
    const c = sessionCookie("t", new Date("2027-01-01T00:00:00Z"), { NODE_ENV: "production" });
    for (const x of ["swan_session=t", "HttpOnly", "SameSite=Lax", "Secure", "Path=/"]) expect(c).toContain(x);
    expect(sessionCookie(null, null, {})).toContain("Max-Age=0");
  });

  it("운영에서 가입 코드가 없거나 짧으면 가입을 닫는다", () => {
    expect(signupMode({ NODE_ENV: "production" })).toBe("closed");
    expect(signupMode({ NODE_ENV: "production", SWAN_SIGNUP_CODE: "short" })).toBe("closed");
    expect(signupMode({ NODE_ENV: "production", SWAN_SIGNUP_CODE: "long-enough" })).toBe("code");
    expect(signupMode({ NODE_ENV: "development" })).toBe("open");
  });

  it("아이디는 소문자로 맞추고 형식을 확인한다", () => {
    expect(SignupBody.parse({ login_id: " Ramgi_01 ", password: "12345678" }).login_id).toBe("ramgi_01");
    for (const login_id of ["abc", "한글아이디", "a b c d", "x".repeat(21)]) expect(SignupBody.safeParse({ login_id, password: "12345678" }).success, login_id).toBe(false);
    expect(SignupBody.safeParse({ login_id: "ramgi", password: "1234567" }).success).toBe(false);
  });
});

const testDbUrl = process.env["TEST_DATABASE_URL"];

describe.skipIf(!testDbUrl)("가입·로그인·세션 (테스트 DB)", () => {
  const db = createPrismaClient(testDbUrl);
  const store = createAccountStore(db);
  const now = new Date("2026-12-02T00:00:00Z");
  const later = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
  const env = { NODE_ENV: "production", SWAN_SIGNUP_CODE: "beta-2026-code" };
  const body = (login_id: string, code?: string) => ({ login_id, password: "correct-horse", code });
  const codeOf = (p: Promise<unknown>) => p.then(() => "OK", (e: unknown) => (e as AuthError).code);

  afterAll(() => db.$disconnect());
  beforeEach(async () => {
    await db.appUser.deleteMany({ where: { credential: { login_id: { startsWith: "t87_" } } } });
  });

  it("가입 코드가 맞아야 가입되고, 가입하면 바로 로그인된 세션이 생긴다. DB에는 토큰·비밀번호 원문이 없다", async () => {
    expect(await codeOf(signup(store, body("t87_a"), now, env))).toBe("SIGNUP_CODE");
    expect(await codeOf(signup(store, body("t87_a", "wrong"), now, env))).toBe("SIGNUP_CODE");
    expect(await codeOf(signup(store, body("t87_a", "x"), now, { NODE_ENV: "production" }))).toBe("SIGNUP_CLOSED");
    const r = await signup(store, body("t87_a", "beta-2026-code"), now, env);
    expect(await store.sessionUser(tokenHash(r.token), now)).toEqual({ user_id: r.user.user_id, login_id: "t87_a" });
    const rows = JSON.stringify([await db.userCredential.findMany(), await db.loginSession.findMany()]);
    expect(rows).not.toContain(r.token);
    expect(rows).not.toContain("correct-horse");
  });

  it("같은 아이디는 동시에 가입해도 하나만 된다", async () => {
    const all = await Promise.allSettled([1, 2, 3].map(() => signup(store, body("t87_dup", "beta-2026-code"), now, env)));
    expect(all.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of all) if (r.status === "rejected") expect(r.reason).toBeInstanceOf(LoginIdTakenError);
    expect(await db.userCredential.count({ where: { login_id: "t87_dup" } })).toBe(1);
  });

  it("없는 아이디와 틀린 비밀번호는 같은 응답. 10번 틀리면 맞는 비밀번호도 10분 동안 막히고, 지나면 풀린다", async () => {
    await signup(store, body("t87_lock", "beta-2026-code"), now, env);
    const wrong = { login_id: "t87_lock", password: "nope" };
    const right = { login_id: "t87_lock", password: "correct-horse" };
    expect(await codeOf(login(store, { login_id: "t87_none", password: "nope" }, now))).toBe("INVALID_LOGIN");
    for (let i = 0; i < LOGIN_RULES.maxFailures; i++) expect(await codeOf(login(store, wrong, now))).toBe("INVALID_LOGIN");
    const locked = await login(store, right, later(1)).catch((e: unknown) => e as AuthError);
    expect(locked).toMatchObject({ code: "LOGIN_LOCKED", status: 429, retryAfterSeconds: 9 * 60 });
    expect(await codeOf(login(store, right, later(11)))).toBe("OK");
    // 성공하면 실패 횟수가 지워짐
    expect((await db.userCredential.findUnique({ where: { login_id: "t87_lock" } }))!.failed_count).toBe(0);
  });

  it("틀린 비밀번호를 동시에 40번 보내도 확인받는 시도는 10번뿐이고 나머지는 잠김 (#258 리뷰)", async () => {
    await signup(store, body("t87_par", "beta-2026-code"), now, env);
    const codes = await Promise.all(Array.from({ length: 40 }, () => codeOf(login(store, { login_id: "t87_par", password: "nope" }, now))));
    expect(codes.filter((c) => c === "INVALID_LOGIN")).toHaveLength(LOGIN_RULES.maxFailures);
    expect(codes.filter((c) => c === "LOGIN_LOCKED")).toHaveLength(30);
  });

  it("세션은 30일 뒤·로그아웃·비밀번호 재설정 뒤에 쓸 수 없다", async () => {
    const a = await signup(store, body("t87_s", "beta-2026-code"), now, env);
    expect(await store.sessionUser(tokenHash(a.token), later(30 * 24 * 60))).toBeNull();
    const b = await login(store, { login_id: "t87_s", password: "correct-horse" }, now);
    await store.endSession(tokenHash(a.token));
    expect(await store.sessionUser(tokenHash(a.token), now)).toBeNull();
    expect(await store.sessionUser(tokenHash(b.token), now)).not.toBeNull(); // 다른 기기는 그대로
    await store.setPassword("t87_s", await hashPassword("new-password"));
    expect(await store.sessionUser(tokenHash(b.token), now)).toBeNull();
    expect(await codeOf(login(store, { login_id: "t87_s", password: "correct-horse" }, now))).toBe("INVALID_LOGIN");
    expect(await codeOf(login(store, { login_id: "t87_s", password: "new-password" }, now))).toBe("OK");
    await expect(store.setPassword("t87_none", "x")).rejects.toThrow(NotFoundError);
  });

  it("사용자 A의 과목은 사용자 B에게 보이지도 수정되지도 않는다 (#87 완료 기준)", async () => {
    const repo = createRepository(db);
    const [a, b] = [await signup(store, body("t87_ua", "beta-2026-code"), now, env), await signup(store, body("t87_ub", "beta-2026-code"), now, env)];
    const course = await repo.createCourse(a.user.user_id, { name: "금융공학", exam_date: "2026-12-21" });
    expect(await repo.listCourses(b.user.user_id)).toEqual([]);
    await expect(repo.updateCourse(b.user.user_id, course.course_id, { name: "x" })).rejects.toThrow(NotFoundError);
    await expect(repo.deleteCourse(b.user.user_id, course.course_id)).rejects.toThrow(NotFoundError);
  });
});
