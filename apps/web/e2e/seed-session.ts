/**
 * E2E 전용 로그인 세션 (#282). Playwright 픽스처(e2e/fixtures.ts)가 테스트마다 실행함 — 앱에는 테스트용 로그인 경로를 만들지 않음.
 *
 * Google 로그인을 브라우저로 거칠 수 없어서, 실제 로그인(lib/server/login.ts enter)이 만드는 것과 같은
 * 계정(app_user + google_account)과 세션(login_session, 토큰 해시만 저장)을 E2E DB에 직접 만들고 토큰을 stdout으로 돌려줌.
 * 앱 코드는 바뀌지 않으므로 운영 서버에서 열리는 경로가 없음. DB 이름에 e2e·test가 없으면 거부(실수로 운영 DB에 쓰지 않게).
 *
 * 실행: pnpm --filter @swan/db exec tsx ../../apps/web/e2e/seed-session.ts  (DATABASE_URL 필요)
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createAccountStore, createPrismaClient } from "@swan/db";

const url = process.env["DATABASE_URL"] ?? "";
const dbName = url.replace(/[?#].*$/, "").split("/").pop() ?? "";
if (!/e2e|test/i.test(dbName)) {
  console.error(`[e2e] DATABASE_URL의 DB 이름(${dbName || "없음"})에 'e2e' 또는 'test'가 없어 세션을 만들지 않습니다`);
  process.exit(1);
}

// lib/server/login.ts와 같은 방식: 토큰은 32바이트 base64url, DB에는 sha256 해시만
const token = randomBytes(32).toString("base64url");
const tokenHash = createHash("sha256").update(token).digest("hex");
const db = createPrismaClient(url);
try {
  const store = createAccountStore(db);
  // 실행마다 새 사용자 → 이전 실행의 데이터와 섞이지 않음
  const id = randomUUID();
  const user = await store.create({ sub: `e2e-${id}`, email: `e2e-${id.slice(0, 8)}@example.com` }, null);
  if (!user) throw new Error("E2E 사용자를 만들지 못했습니다");
  const now = new Date();
  await store.startSession(user.user_id, tokenHash, now, new Date(now.getTime() + 86_400_000));
  process.stdout.write(JSON.stringify({ token, user_id: user.user_id }));
} finally {
  await db.$disconnect();
}
