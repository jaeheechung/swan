import { execSync } from "node:child_process";

/** TEST_DATABASE_URL이 있으면 테스트 DB에 마이그레이션을 적용합니다. 없으면 DB 테스트는 건너뜁니다. */
export default function setup() {
  const url = process.env["TEST_DATABASE_URL"];
  if (!url) {
    console.warn("[db] TEST_DATABASE_URL이 없어 저장소 계층 테스트를 건너뜁니다 (pnpm db:up 후 .env 설정)");
    return;
  }
  if (!/test/i.test(url)) throw new Error("TEST_DATABASE_URL에는 'test'가 들어간 DB 이름을 쓰세요 (테스트가 데이터를 지웁니다)");
  execSync("pnpm exec prisma migrate deploy", {
    cwd: new URL("..", import.meta.url),
    env: { ...process.env, DATABASE_URL: url, DIRECT_URL: url },
    stdio: "pipe",
  });
}
