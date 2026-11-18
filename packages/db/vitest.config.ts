import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const rootEnv = fileURLToPath(new URL("../../.env", import.meta.url));
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

export default defineConfig({
  test: {
    // 저장소 계층 테스트는 TEST_DATABASE_URL의 DB에 마이그레이션을 적용한 뒤 실행합니다
    globalSetup: ["./test/global-setup.ts"],
    // DB 테스트 파일끼리 데이터를 지우므로 파일을 순서대로 실행
    fileParallelism: false,
  },
});
