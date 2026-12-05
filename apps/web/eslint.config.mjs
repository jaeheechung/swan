// 린트 (#282): Next 기본 구성(core-web-vitals + typescript). `pnpm lint`(루트) 또는 `pnpm --filter @swan/web lint`
import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

export default defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    rules: {
      // 객체에서 키를 빼는 구조 분해({ [id]: _, ...rest })처럼 _로 시작하는 이름은 일부러 안 쓰는 값
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_", destructuredArrayIgnorePattern: "^_" }],
      // 끔: effect 안에서 데이터를 불러와 상태를 바꾸는 기존 화면(7곳)이 모두 걸림. 고치려면 데이터 불러오기 구조를 바꿔야 해서
      // 동작이 달라질 수 있음 (#282 린트 PR). TODO(프론트 파트): 데이터 패칭 방식을 정할 때 다시 켬
      "react-hooks/set-state-in-effect": "off",
    },
  },
  globalIgnores([".next/**", "out/**", "build/**", "next-env.d.ts"]),
]);
