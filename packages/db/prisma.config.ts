/**
 * Prisma ORM 7 설정 (Prisma CLI 전용: migrate · generate · db seed)
 *
 * - Prisma 7은 .env를 자동으로 읽지 않으므로 저장소 루트의 .env를 직접 불러옵니다.
 *   (배포·CI에서는 파일 없이 환경변수로 주입)
 * - CLI(마이그레이션)는 직접(direct) 연결 주소 DIRECT_URL을 씁니다.
 *   앱 실행 시의 풀링 주소 DATABASE_URL은 src/client.ts의 드라이버 어댑터가 씁니다.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "prisma/config";

const rootEnv = fileURLToPath(new URL("../../.env", import.meta.url));
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
    seed: "tsx prisma/seed.ts",
  },
  datasource: {
    // generate는 DB 접속이 필요 없으므로 값이 없어도 동작합니다.
    url: process.env["DIRECT_URL"] ?? process.env["DATABASE_URL"] ?? "",
  },
});
