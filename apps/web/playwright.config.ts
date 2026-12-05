/**
 * 브라우저 E2E (#282): 운영 빌드(next start)를 띄워 핵심 흐름 한 줄기를 확인.
 * 먼저 `pnpm build`, 그리고 E2E 전용 DB(이름에 e2e·test)에 마이그레이션을 적용해 두고 DATABASE_URL로 넘김.
 *   DATABASE_URL=postgresql://…/swan_e2e pnpm --filter @swan/web e2e
 * 서비스 AI는 끔(LLM_PROVIDER=mock → 규칙 기반). 로그인은 e2e/fixtures.ts가 테스트마다 만드는 세션 쿠키로.
 */
import { defineConfig, devices } from "@playwright/test";

// next.config.ts는 비어 있는 환경변수를 루트 .env 값으로 채우므로, DB는 반드시 명시해야 함 (개발 DB에 쓰지 않게)
const db = process.env["DATABASE_URL"] ?? "";
if (!/e2e|test/i.test(db.replace(/[?#].*$/, "").split("/").pop() ?? "")) {
  throw new Error("E2E는 DB 이름에 'e2e' 또는 'test'가 들어간 DATABASE_URL로 실행하세요 (테스트 사용자·계획을 만듭니다)");
}

// 구현 가정: 개발 서버(3000)와 겹치지 않는 포트
const PORT = Number(process.env["E2E_PORT"] ?? 3100);
const baseURL = `http://localhost:${PORT}`;

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.e2e.ts",
  // 테스트마다 사용자는 따로지만, 서버 하나·CI 러너 하나라 순서대로
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env["CI"],
  retries: process.env["CI"] ? 1 : 0,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: process.env["CI"] ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL,
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 1000 } } }],
  webServer: {
    command: `pnpm exec next start -p ${PORT}`,
    url: `${baseURL}/api/health`,
    reuseExistingServer: false,
    timeout: 60_000,
    // "gemini"가 아니면 규칙 기반 mock. 빈 값이면 루트 .env 값으로 채워지므로 이름을 적어 둠
    env: { LLM_PROVIDER: "mock", DATABASE_URL: db, DIRECT_URL: db },
    stdout: "pipe",
  },
});
