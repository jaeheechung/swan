/**
 * E2E 공통 (#282): 테스트마다 새 사용자·로그인 세션을 만들어 쿠키로 넣음 (seed-session.ts 참고).
 * 다시 시도(retry)해도 이전 시도의 과목·계획과 섞이지 않음.
 */
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test as base } from "@playwright/test";
import { SESSION_COOKIE } from "../lib/shared/auth-rules";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function seedSession(): string {
  const out = execFileSync("pnpm", ["--filter", "@swan/db", "exec", "tsx", "../../apps/web/e2e/seed-session.ts"], {
    cwd: repoRoot,
    env: process.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  // pnpm이 앞에 붙이는 출력이 있을 수 있어 마지막 JSON 줄만 읽음
  const json = out.trim().split("\n").filter((l) => l.startsWith("{")).at(-1);
  if (!json) throw new Error(`E2E 세션을 만들지 못했습니다: ${out}`);
  return (JSON.parse(json) as { token: string }).token;
}

export const test = base.extend({
  context: async ({ context, baseURL }, use) => {
    const { hostname } = new URL(baseURL!);
    await context.addCookies([{ name: SESSION_COOKIE, value: seedSession(), domain: hostname, path: "/", httpOnly: true, secure: false, sameSite: "Lax" }]);
    await use(context);
  },
});

export { expect } from "@playwright/test";
