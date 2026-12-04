/**
 * 기준 커밋 이후 추가·수정된 마이그레이션을 검사합니다 (CI의 PR 검사, 규칙은 ./migration-safety).
 *   pnpm --filter @swan/db check:migrations <기준 커밋>   예: origin/main
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type MigrationChange, migrationProblems } from "./migration-safety";

const base = process.argv.slice(2).filter((a) => a !== "--")[0];
if (!base) {
  console.error("기준 커밋을 적어 주세요 (예: origin/main)");
  process.exit(1);
}

const root = fileURLToPath(new URL("../../..", import.meta.url));
const changes: MigrationChange[] = execFileSync(
  "git",
  ["diff", "--name-status", "--no-renames", "--diff-filter=AM", base, "HEAD", "--", "packages/db/prisma/migrations/*.sql"],
  { cwd: root, encoding: "utf8" },
)
  .split("\n")
  .filter(Boolean)
  .map((line) => {
    const [status, file] = line.split("\t") as ["A" | "M", string];
    return { status, file, sql: readFileSync(resolve(root, file), "utf8") };
  });

const problems = migrationProblems(changes);
for (const problem of problems) console.error(`✗ ${problem}`);
if (problems.length) {
  console.error("\n배포 중 이전 코드가 깨지거나 데이터가 사라지거나, 운영 DB에 반영되지 않을 수 있습니다. 추가만 하도록 나누거나,");
  console.error("팀이 합의한 변경이면 새 마이그레이션 파일에 `-- allow-unsafe-migration: 이유`를 적으세요 (docs/04-deploy.md 6절).");
  process.exit(1);
}
console.log(`마이그레이션 ${changes.length}개 확인, 문제 없음`);
