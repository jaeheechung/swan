import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import type { NextConfig } from "next";
import { SECURITY_HEADERS } from "./lib/shared/security-headers";

/**
 * 저장소 루트의 .env(DATABASE_URL 등)를 불러옵니다. 배포·CI에서는 파일 없이 환경변수로 주입합니다.
 * process.loadEnvFile은 이미 있는 키를 덮지 않아, 예전 apps/web/.env.local의 빈 값(DATABASE_URL=)이
 * 루트 값을 가리는 문제가 있어 직접 읽어 "없거나 빈 값"인 키만 채웁니다.
 * (next 명령은 apps/web에서 실행되므로 cwd 기준)
 */
const rootEnv = resolve(process.cwd(), "../../.env");
if (existsSync(rootEnv)) {
  for (const [key, value] of Object.entries(parseEnv(readFileSync(rootEnv, "utf8")))) {
    if (!process.env[key]) process.env[key] = value;
  }
}

const nextConfig: NextConfig = {
  // 워크스페이스 패키지를 TS 소스 그대로 가져와 빌드
  transpilePackages: ["@swan/contracts", "@swan/scheduler", "@swan/agent", "@swan/db"],
  // X-Powered-By: Next.js를 보내지 않음 (#282)
  poweredByHeader: false,
  // 보안 헤더 (#282, lib/shared/security-headers.ts)
  async headers() {
    return [{ source: "/:path*", headers: SECURITY_HEADERS }];
  },
};

export default nextConfig;
