import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const rootEnv = fileURLToPath(new URL("../../.env", import.meta.url));
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL(".", import.meta.url)) } },
  test: {
    // 서비스 테스트는 TEST_DATABASE_URL의 DB를 씁니다. 마이그레이션 적용은 packages/db의 설정을 그대로 재사용
    globalSetup: ["../../packages/db/test/global-setup.ts"],
    // DB 테스트 파일끼리 데이터를 지우므로 파일을 순서대로 실행
    fileParallelism: false,
  },
});
