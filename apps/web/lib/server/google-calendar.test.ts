/** Google 캘린더 연동(#210) — 순수 변환과 가짜 Google 응답으로 연결·동기화·해제. 테스트 DB 사용 부분은 DB 없으면 건너뜀 */
import { createMockAgent, withValidation } from "@swan/agent";
import { createPrismaClient, createRepository } from "@swan/db";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildAuthUrl, emailFromIdToken, eventsToBusy, type GoogleConfig, googleConfig, listPrimaryEvents, refreshAccessToken, safeReturn } from "./google-calendar";
import { decryptToken, encryptToken, parseTokenKey } from "./token-crypto";
import {
  buildInitialPlan,
  calendarSyncRange,
  connectGoogleCalendar,
  disconnectGoogleCalendarAndReplan,
  getGoogleCalendarStatus,
  submitExternalSource,
  syncGoogleCalendarAndReplan,
} from "./planning";

const TOKEN_KEY = Buffer.alloc(32, 9);
const KEY_B64 = TOKEN_KEY.toString("base64");
const CONFIG: GoogleConfig = { clientId: "cid.apps.googleusercontent.com", clientSecret: "secret", redirectUri: null, tokenKey: TOKEN_KEY };
const jwt = (payload: object) => `x.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.y`;

describe("google-calendar 순수 함수", () => {
  it("클라이언트 ID·비밀값·토큰 암호화 키가 모두 있어야 설정되고, 운영에서는 리디렉션 URI도 필요", () => {
    expect(googleConfig({})).toBeNull();
    expect(googleConfig({ GOOGLE_CLIENT_ID: "a", GOOGLE_CLIENT_SECRET: " ", GOOGLE_TOKEN_KEY: KEY_B64 })).toBeNull();
    expect(googleConfig({ GOOGLE_CLIENT_ID: "a", GOOGLE_CLIENT_SECRET: "b" })).toBeNull(); // 키 없음
    expect(googleConfig({ GOOGLE_CLIENT_ID: "a", GOOGLE_CLIENT_SECRET: "b", GOOGLE_TOKEN_KEY: "short" })).toBeNull(); // 32바이트 아님
    expect(googleConfig({ GOOGLE_CLIENT_ID: "a", GOOGLE_CLIENT_SECRET: "b", GOOGLE_TOKEN_KEY: KEY_B64, GOOGLE_REDIRECT_URI: "https://x/cb" })).toEqual({
      clientId: "a", clientSecret: "b", redirectUri: "https://x/cb", tokenKey: TOKEN_KEY,
    });
    expect(googleConfig({ GOOGLE_CLIENT_ID: "a", GOOGLE_CLIENT_SECRET: "b", GOOGLE_TOKEN_KEY: KEY_B64, NODE_ENV: "production" })).toBeNull();
    expect(googleConfig({ GOOGLE_CLIENT_ID: "a", GOOGLE_CLIENT_SECRET: "b", GOOGLE_TOKEN_KEY: TOKEN_KEY.toString("hex") })?.tokenKey).toEqual(TOKEN_KEY);
  });

  it("토큰 암호화: 같은 키로만 풀리고, 평문·다른 키·손상은 null", () => {
    const stored = encryptToken("rt-secret", TOKEN_KEY);
    expect(stored).toMatch(/^v1:/);
    expect(stored).not.toContain("rt-secret");
    expect(decryptToken(stored, TOKEN_KEY)).toBe("rt-secret");
    expect(decryptToken(stored, Buffer.alloc(32, 1))).toBeNull();
    expect(decryptToken("rt-secret", TOKEN_KEY)).toBeNull();
    // 마지막 바이트를 뒤집어 손상시킴 (글자를 정해 바꾸면 가끔 원래와 같은 값이 되어 테스트가 흔들림)
    const bytes = Buffer.from(stored.slice("v1:".length), "base64url");
    bytes[bytes.length - 1]! ^= 1;
    expect(decryptToken(`v1:${bytes.toString("base64url")}`, TOKEN_KEY)).toBeNull();
    expect(parseTokenKey(undefined)).toBeNull();
  });

  it("토큰 오류: invalid_grant만 다시 연결(401), 설정 오류(redirect_uri_mismatch 등)는 코드를 담아 502", async () => {
    const reply = (status: number, body: object) => vi.fn(async () => Response.json(body, { status })) as unknown as typeof fetch;
    await expect(refreshAccessToken(CONFIG, "rt", new Date(), reply(400, { error: "invalid_grant" }))).rejects.toMatchObject({ code: "AUTH_FAILED", status: 401 });
    const mis = refreshAccessToken(CONFIG, "rt", new Date(), reply(400, { error: "redirect_uri_mismatch" }));
    await expect(mis).rejects.toMatchObject({ code: "UPSTREAM", status: 502 });
    await expect(refreshAccessToken(CONFIG, "rt", new Date(), reply(401, { error: "invalid_client" }))).rejects.toThrow(/invalid_client.*연동 설정/);
  });

  it("일정 403: 할당량 초과면 502(다시 연결 안내 안 함), 권한 문제면 401. 깨진 응답은 500이 아니라 502", async () => {
    const reply = (status: number, body: string) => vi.fn(async () => new Response(body, { status })) as unknown as typeof fetch;
    const quota = JSON.stringify({ error: { errors: [{ reason: "rateLimitExceeded" }] } });
    await expect(listPrimaryEvents("at", "a", "b", reply(403, quota))).rejects.toMatchObject({ code: "UPSTREAM" });
    const perm = JSON.stringify({ error: { errors: [{ reason: "insufficientPermissions" }] } });
    await expect(listPrimaryEvents("at", "a", "b", reply(403, perm))).rejects.toMatchObject({ code: "AUTH_FAILED" });
    await expect(listPrimaryEvents("at", "a", "b", reply(200, "<html>oops"))).rejects.toMatchObject({ code: "UPSTREAM" });
  });

  it("동의 화면 주소: 읽기 전용 범위·offline·state", () => {
    const u = new URL(buildAuthUrl(CONFIG, "http://localhost:3000/api/calendar/google/callback", "n.s"));
    expect(u.origin + u.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(u.searchParams.get("scope")).toContain("calendar.events.readonly");
    expect(u.searchParams.get("access_type")).toBe("offline");
    expect(u.searchParams.get("state")).toBe("n.s");
  });

  it("일정 → 바쁜 구간: 취소·종일·투명·거절은 빼고 제목·키를 남긴다", () => {
    const busy = eventsToBusy([
      { id: "b", summary: "팀 회의", start: { dateTime: "2026-12-02T19:00:00+09:00" }, end: { dateTime: "2026-12-02T20:00:00+09:00" } },
      { id: "a", summary: " 동아리 ", start: { dateTime: "2026-12-01T10:00:00Z" }, end: { dateTime: "2026-12-01T11:00:00Z" } },
      { id: "c", status: "cancelled", start: { dateTime: "2026-12-01T10:00:00Z" }, end: { dateTime: "2026-12-01T11:00:00Z" } },
      { id: "d", summary: "시험기간", start: { date: "2026-12-01" }, end: { date: "2026-12-02" } },
      { id: "e", transparency: "transparent", start: { dateTime: "2026-12-01T10:00:00Z" }, end: { dateTime: "2026-12-01T11:00:00Z" } },
      { id: "f", attendees: [{ self: true, responseStatus: "declined" }], start: { dateTime: "2026-12-01T10:00:00Z" }, end: { dateTime: "2026-12-01T11:00:00Z" } },
      { id: "g", start: { dateTime: "2026-12-01T12:00:00Z" }, end: { dateTime: "2026-12-01T12:00:00Z" } },
    ]);
    expect(busy).toEqual([
      { start: "2026-12-01T10:00:00.000Z", end: "2026-12-01T11:00:00.000Z", title: "동아리", event_key: "google:a" },
      { start: "2026-12-02T10:00:00.000Z", end: "2026-12-02T11:00:00.000Z", title: "팀 회의", event_key: "google:b" },
    ]);
  });

  it("id_token의 email, 돌아갈 경로는 같은 사이트만", () => {
    expect(emailFromIdToken(jwt({ email: "me@example.com" }))).toBe("me@example.com");
    expect(emailFromIdToken("broken")).toBeNull();
    expect(safeReturn("/plan/new")).toBe("/plan/new");
    expect(safeReturn("//evil.com")).toBe("/");
    expect(safeReturn("https://evil.com")).toBe("/");
  });

  it("동기화 범위: 어제 0시(KST) ~ max(마지막 시험일, 오늘+4주) 다음 날 0시", () => {
    expect(calendarSyncRange(["2026-12-10", "2027-01-14"], new Date("2026-11-30T03:00:00Z"))).toEqual({
      timeMin: "2026-11-28T15:00:00.000Z",
      timeMax: "2027-01-14T15:00:00.000Z",
    });
    // 시험이 4주 안이면 최소 4주(오늘+28일)까지 읽음
    expect(calendarSyncRange(["2026-12-10"], new Date("2026-11-30T03:00:00Z")).timeMax).toBe("2026-12-28T15:00:00.000Z");
  });
});

const testDbUrl = process.env["TEST_DATABASE_URL"];
const OWNER = "owner-gcal";

/** 토큰·일정 엔드포인트를 흉내 내는 fetch */
function fakeGoogle(events: () => object[], opts: { revoked?: boolean; rotate?: boolean; eventsDown?: boolean } = {}) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://oauth2.googleapis.com/revoke")) return new Response(null, { status: 200 });
    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      if (opts.revoked) return Response.json({ error: "invalid_grant" }, { status: 400 });
      const grant = new URLSearchParams(String(init?.body)).get("grant_type");
      return Response.json({
        access_token: `at-${grant}`,
        expires_in: 3600,
        ...(grant === "authorization_code" ? { refresh_token: "rt-1", id_token: jwt({ email: "student@example.com" }) } : {}),
        ...(grant === "refresh_token" && opts.rotate ? { refresh_token: "rt-2" } : {}),
      });
    }
    if (url.startsWith("https://www.googleapis.com/calendar/v3/calendars/primary/events")) {
      if (opts.eventsDown) return new Response("busy", { status: 503 });
      expect((init?.headers as Record<string, string>).authorization).toMatch(/^Bearer at-/);
      return Response.json({ items: events() });
    }
    throw new Error(`예상하지 못한 요청 ${url}`);
  });
}

describe.skipIf(!testDbUrl)("Google 캘린더 연결·동기화·해제 (#210, 테스트 DB)", () => {
  const db = createPrismaClient(testDbUrl);
  const repo = createRepository(db);
  const agent = withValidation(createMockAgent());
  const now = new Date("2026-11-30T15:00:00Z"); // 12-01 00:00 KST
  // 12-01(화) 19:00–21:00 KST 일정
  let events: object[] = [{ id: "ev1", summary: "동아리 회의", start: { dateTime: "2026-12-01T19:00:00+09:00" }, end: { dateTime: "2026-12-01T21:00:00+09:00" } }];

  afterAll(() => db.$disconnect());
  beforeEach(async () => {
    await repo.ensureUser(OWNER, "캘린더 테스트");
    await repo.resetUserData(OWNER);
    const course = await repo.createCourse(OWNER, { name: "금융공학", exam_date: "2026-12-12", priority_level: "HIGH" });
    await submitExternalSource(repo, agent, OWNER, { course_id: course.course_id, kind: "SYLLABUS", text: "Ch.3 파생상품 ..." });
    await repo.replaceWeeklyAvailability(OWNER, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start_minute: 18 * 60, end_minute: 22 * 60 })));
    await buildInitialPlan(repo, agent, OWNER, undefined, now);
  });

  it("연결하면 일정이 제목과 함께 바쁜 시간으로 저장되고, 그 시간에는 배정하지 않는다", async () => {
    const fetchImpl = fakeGoogle(() => events);
    const res = await connectGoogleCalendar(repo, OWNER, "code-1", "http://localhost:3000/api/calendar/google/callback", now, { config: CONFIG, fetchImpl: fetchImpl as unknown as typeof fetch });
    if (!res.synced) throw new Error("동기화 실패");
    expect(res.status).toMatchObject({ configured: true, connected: true, email: "student@example.com", event_count: 1, last_synced_at: now.toISOString() });
    expect(res.busy).toEqual([expect.objectContaining({ title: "동아리 회의", event_key: "google:ev1", start: "2026-12-01T10:00:00.000Z" })]);
    for (const b of res.schedule.blocks) expect(b.start < "2026-12-01T12:00:00.000Z" && "2026-12-01T10:00:00.000Z" < b.end).toBe(false);
    // 토큰은 상태 응답에 나오지 않고, DB에는 암호화돼 저장됨
    expect(JSON.stringify(await getGoogleCalendarStatus(repo, OWNER, { config: CONFIG }))).not.toContain("rt-1");
    const conn = await repo.getGoogleCalendarConnection(OWNER);
    expect(conn?.refresh_token).toMatch(/^v1:/);
    expect(decryptToken(conn!.refresh_token, TOKEN_KEY)).toBe("rt-1");
    expect(conn?.access_token).not.toContain("at-authorization_code");
  });

  it("제목·ID가 500자를 넘는 일정이 있어도 잘라 저장하고 나머지와 함께 동기화된다 — 키는 다시 동기화해도 같음 (#240)", async () => {
    const at = (h: number) => ({ dateTime: `2026-12-01T${h}:00:00+09:00` });
    const long = [{ id: "x".repeat(600), summary: "가".repeat(501), start: at(19), end: at(20) }, { id: "ev2", summary: "짧은 일정", start: at(20), end: at(21) }];
    const deps = { config: CONFIG, fetchImpl: fakeGoogle(() => long) as unknown as typeof fetch };
    const res = await connectGoogleCalendar(repo, OWNER, "code-1", "cb", now, deps);
    if (!res.synced) throw new Error("동기화 실패");
    expect(res.busy.map((b) => b.title!.length)).toEqual([500, 5]);
    const again = await syncGoogleCalendarAndReplan(repo, OWNER, now, deps);
    expect(again.busy.map((b) => b.event_key)).toEqual(res.busy.map((b) => b.event_key));
    expect(again.busy[0]!.event_key!.length).toBeLessThanOrEqual(250);
  });

  it("일정을 읽는 동안 연결을 해제하거나 다시 연결하면, 늦게 끝난 동기화가 옛 일정을 저장하지 않는다 (#241)", async () => {
    const deps = { config: CONFIG, fetchImpl: fakeGoogle(() => events) as unknown as typeof fetch };
    const during = (action: () => Promise<unknown>) => ({
      config: CONFIG,
      fetchImpl: (async (u: string, init?: RequestInit) => {
        if (String(u).includes("/calendars/primary/events")) await action();
        return deps.fetchImpl(u, init);
      }) as unknown as typeof fetch,
    });
    await connectGoogleCalendar(repo, OWNER, "code-1", "cb", now, deps);
    await expect(syncGoogleCalendarAndReplan(repo, OWNER, now, during(() => disconnectGoogleCalendarAndReplan(repo, OWNER, now, deps)))).rejects.toMatchObject({ code: "NOT_CONNECTED" });
    expect(await repo.listCalendarBusy(OWNER)).toEqual([]);

    await connectGoogleCalendar(repo, OWNER, "code-1", "cb", now, deps);
    const later = new Date(now.getTime() + 60_000);
    await expect(syncGoogleCalendarAndReplan(repo, OWNER, now, during(() => connectGoogleCalendar(repo, OWNER, "code-2", "cb", later, { config: CONFIG, fetchImpl: fakeGoogle(() => []) as unknown as typeof fetch })))).rejects.toMatchObject({ code: "NOT_CONNECTED" });
    expect(await repo.listCalendarBusy(OWNER)).toEqual([]);
    // 옛 연결의 늦은 토큰 갱신이 새 연결의 토큰을 덮지 않음
    const before = await repo.getGoogleCalendarConnection(OWNER);
    await repo.updateGoogleCalendarConnection(OWNER, { access_token: "옛 토큰" }, now.toISOString());
    expect(await repo.getGoogleCalendarConnection(OWNER)).toEqual(before);
  });

  it("연결은 됐는데 첫 동기화만 실패하면 연결은 남기고 synced=false로 알린다", async () => {
    const res = await connectGoogleCalendar(repo, OWNER, "code-1", "cb", now, { config: CONFIG, fetchImpl: fakeGoogle(() => events, { eventsDown: true }) as unknown as typeof fetch });
    expect(res.synced).toBe(false);
    if (res.synced) return;
    expect(res.syncError.code).toBe("UPSTREAM");
    expect(res.status).toMatchObject({ connected: true, last_synced_at: null });
  });

  it("갱신 때 새 refresh_token을 주면(rotation) 바꿔 저장하고, 연결 해제 때 Google 권한을 취소한다", async () => {
    const fetchImpl = fakeGoogle(() => events, { rotate: true });
    const deps = { config: CONFIG, fetchImpl: fetchImpl as unknown as typeof fetch };
    await connectGoogleCalendar(repo, OWNER, "code-1", "cb", now, deps);
    await syncGoogleCalendarAndReplan(repo, OWNER, new Date(now.getTime() + 2 * 3600_000), deps);
    expect(decryptToken((await repo.getGoogleCalendarConnection(OWNER))!.refresh_token, TOKEN_KEY)).toBe("rt-2");
    const out = await disconnectGoogleCalendarAndReplan(repo, OWNER, now, deps);
    expect(out.revoked).toBe(true);
    const revokeCall = fetchImpl.mock.calls.find(([u]) => String(u).startsWith("https://oauth2.googleapis.com/revoke"));
    expect(String(revokeCall?.[1]?.body)).toContain("token=rt-2");
    expect(await repo.getGoogleCalendarConnection(OWNER)).toBeNull();
  });

  it("다시 동기화하면 취소된 일정이 빠지고(교체), 만료된 접근 토큰은 갱신 토큰으로 바꾼다", async () => {
    const fetchImpl = fakeGoogle(() => events);
    await connectGoogleCalendar(repo, OWNER, "code-1", "cb", now, { config: CONFIG, fetchImpl: fetchImpl as unknown as typeof fetch });
    events = [];
    const later = new Date(now.getTime() + 2 * 3600_000); // 접근 토큰 만료 뒤
    const res = await syncGoogleCalendarAndReplan(repo, OWNER, later, { config: CONFIG, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(res.busy).toEqual([]);
    expect(fetchImpl.mock.calls.some(([, init]) => String(init?.body).includes("grant_type=refresh_token"))).toBe(true);
    expect(decryptToken((await repo.getGoogleCalendarConnection(OWNER))!.access_token!, TOKEN_KEY)).toBe("at-refresh_token");
  });

  it("권한이 취소되면 401 AUTH_FAILED이고 저장된 일정은 그대로, 연결 해제하면 일정도 비운다", async () => {
    events = [{ id: "ev1", summary: "x", start: { dateTime: "2026-12-01T19:00:00+09:00" }, end: { dateTime: "2026-12-01T21:00:00+09:00" } }];
    await connectGoogleCalendar(repo, OWNER, "code-1", "cb", now, { config: CONFIG, fetchImpl: fakeGoogle(() => events) as unknown as typeof fetch });
    const later = new Date(now.getTime() + 2 * 3600_000);
    await expect(syncGoogleCalendarAndReplan(repo, OWNER, later, { config: CONFIG, fetchImpl: fakeGoogle(() => events, { revoked: true }) as unknown as typeof fetch })).rejects.toMatchObject({
      code: "AUTH_FAILED",
      status: 401,
    });
    expect(await repo.listCalendarBusy(OWNER)).toHaveLength(1);
    await disconnectGoogleCalendarAndReplan(repo, OWNER, now);
    expect(await repo.listCalendarBusy(OWNER)).toEqual([]);
    expect(await getGoogleCalendarStatus(repo, OWNER, { config: null })).toMatchObject({ configured: false, connected: false });
  });

  it("연결이 없으면 409 NOT_CONNECTED", async () => {
    await expect(syncGoogleCalendarAndReplan(repo, OWNER, now, { config: CONFIG, fetchImpl: fakeGoogle(() => []) as unknown as typeof fetch })).rejects.toMatchObject({ code: "NOT_CONNECTED", status: 409 });
  });
});
