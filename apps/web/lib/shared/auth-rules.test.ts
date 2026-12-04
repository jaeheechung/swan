/** 로그인 규칙 (#87, DB 없음) */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { crossSiteWrite, inAppBrowser, isPublicPage, loginRequired, safeNext } from "./auth-rules";

describe("로그인 규칙", () => {
  it("운영 빌드는 언제나 로그인 필수 — 환경변수로 끌 수 없다. 로컬은 SWAN_REQUIRE_LOGIN=1일 때만", () => {
    expect(loginRequired({ NODE_ENV: "production" })).toBe(true);
    expect(loginRequired({ NODE_ENV: "production", SWAN_REQUIRE_LOGIN: "0" })).toBe(true);
    expect(loginRequired({ NODE_ENV: "development" })).toBe(false);
    expect(loginRequired({ NODE_ENV: "development", SWAN_REQUIRE_LOGIN: "1" })).toBe(true);
  });

  it("로그인 뒤 돌아갈 곳은 우리 화면만", () => {
    expect(safeNext("/weeks/2026-12-07?x=1")).toBe("/weeks/2026-12-07?x=1");
    for (const bad of [null, "", "https://evil.example", "//evil.example", "/\\evil.example", "/\t/evil.example", "javascript:alert(1)", "/api/auth/logout", "/login", "/login?next=/login"]) expect(safeNext(bad), String(bad)).toBe("/");
  });

  it("로그인 없이 보는 화면은 로그인·서비스 소개·개인정보처리방침뿐 (Google OAuth 심사 요건)", () => {
    for (const p of ["/login", "/about", "/privacy"]) expect(isPublicPage(p), p).toBe(true);
    for (const p of ["/", "/schedule", "/plan/new", "/about/x", "/privacy/", "/api/auth/me"]) expect(isPublicPage(p), p).toBe(false);
  });

  it("다른 사이트에서 온 쓰기만 막는다", () => {
    expect(crossSiteWrite("POST", "https://evil.example", "swan.example")).toBe(true);
    expect(crossSiteWrite("DELETE", "null", "swan.example")).toBe(true);
    expect(crossSiteWrite("POST", "https://swan.example", "swan.example")).toBe(false);
    expect(crossSiteWrite("POST", null, "swan.example")).toBe(false);
    expect(crossSiteWrite("GET", "https://evil.example", "swan.example")).toBe(false);
  });
});

describe("앱 안 브라우저 감지 (Google이 로그인을 막는 곳)", () => {
  const A = "Mozilla/5.0 (Linux; Android 14; SM-S911N";
  const W = "AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0.0.0 Mobile Safari/537.36";
  const I = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)";
  it.each([
    ["카카오톡 Android", `${A} Build/UP1A; wv) ${W} KAKAOTALK 10.9.0`, "kakaotalk"],
    ["카카오톡 iOS", `${I} Mobile/15E148 KAKAOTALK 10.9.0`, "kakaotalk"],
    ["이름 모르는 Android 웹뷰 (에브리타임 등)", `${A}; wv) ${W}`, "android"],
    ["이름 모르는 iOS 웹뷰 (에브리타임 등)", `${I} Mobile/15E148`, "ios"],
    ["인스타그램 iOS", `${I} Mobile/15E148 Safari/604.1 Instagram 350.0`, "ios"],
    ["네이버 앱 Android", `${A}) ${W} NAVER(inapp; search; 1000; 12.9.0)`, "android"],
    ["Chrome Android", `${A}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36`, null],
    ["삼성 인터넷", `${A}) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/27.0 Chrome/125.0.0.0 Mobile Safari/537.36`, null],
    ["Safari iPhone", `${I} Version/18.1 Mobile/15E148 Safari/604.1`, null],
    ["Chrome iPhone", `${I} CriOS/130.0.0.0 Mobile/15E148 Safari/604.1`, null],
    ["데스크톱 Chrome", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36", null],
  ])("%s", (_, ua, expected) => expect(inAppBrowser(ua)).toBe(expected));
});

describe("API 라우트의 사용자 확인", () => {
  // 로그인 없이 부를 수 있는 라우트. 새로 더할 때는 사용자 데이터를 다루지 않는지 확인할 것
  const PUBLIC = ["auth/google/callback", "auth/google/start", "auth/logout", "auth/me", "health", "calendar/google/connect"];
  const root = join(__dirname, "../../app/api");
  const routes = (readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith("route.ts")).map((f) => f.slice(0, -"/route.ts".length));

  it("공개 목록에 없는 라우트는 모두 currentUserId()를 거친다", () => {
    expect(routes.length).toBeGreaterThan(30);
    const source = (r: string) => {
      const s = readFileSync(join(root, r, "route.ts"), "utf8");
      // 대단원·중단원 라우트는 공통 구현(scope-route.ts)에서 확인함
      return s.includes("scopeRoutes(") ? readFileSync(join(__dirname, "../server/scope-route.ts"), "utf8") : s;
    };
    expect(routes.filter((r) => !PUBLIC.includes(r) && !source(r).includes("currentUserId()"))).toEqual([]);
  });
});
