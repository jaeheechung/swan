/**
 * 사용자 테스트 운영 도구 (#237, #239): pnpm --filter @swan/web beta <명령>
 *
 *   users                          가입한 사람 목록 (아이디·가명·가입 시각·과목 수)
 *   usage                          LLM 사용량 (가명·단계·날짜별 호출 수·실패 수·토큰)
 *   errors [개수]                   최근 서버 오류 (참가자가 알려 준 오류 번호로 찾기)
 *   export <파일> [--user 아이디] [--with-text]   학습 기록을 JSON으로 (가명. 자유 입력은 --with-text일 때만)
 *   reset-password <아이디>         임시 비밀번호로 바꾸고 모든 기기에서 로그아웃
 *   delete-user <아이디> --yes <아이디>   계정과 데이터를 모두 삭제 (되돌릴 수 없음)
 *
 * 연결할 DB는 DATABASE_URL (셸 값이 루트 .env보다 우선). 실행할 때마다 어느 DB인지 먼저 보여 줌.
 */
import { randomInt } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAccountStore, createAdminStore, createPrismaClient } from "@swan/db";
import { hashPassword } from "../lib/server/password";

const rootEnv = fileURLToPath(new URL("../../../.env", import.meta.url));
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

const [command, ...rest] = process.argv.slice(2).filter((a) => a !== "--");
const option = (name: string) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
const usageExit = (message: string): never => {
  console.error(message);
  process.exit(1);
};

const url = new URL(process.env["DATABASE_URL"] ?? usageExit("DATABASE_URL이 없습니다"));
console.error(`DB: ${url.hostname}:${url.port || 5432}${url.pathname}`);
const db = createPrismaClient();
const admin = createAdminStore(db);
/** 헷갈리는 글자(0·o·1·l)를 뺀 임시 비밀번호 */
const tempPassword = () => Array.from({ length: 12 }, () => "abcdefghijkmnpqrstuvwxyz23456789"[randomInt(32)]).join("");

async function main() {
  const target = rest[0];
  if (command === "users") console.table(await admin.listUsers());
  else if (command === "usage") console.table(await admin.usage());
  else if (command === "errors") console.table(await admin.listServerErrors(Number(target) || 50));
  else if (command === "export") {
    if (!target || target.startsWith("--")) return usageExit("저장할 파일 경로를 적어 주세요");
    const user = option("--user");
    if (rest.includes("--user") && (!user || user.startsWith("--"))) return usageExit("--user 뒤에 아이디를 적어 주세요 (전원을 내보내려면 --user를 빼세요)");
    // pnpm이 작업 폴더를 바꾸므로 명령을 친 폴더 기준. 있는 파일은 덮지 않고, 본인만 읽을 수 있게
    const file = resolve(process.env["INIT_CWD"] ?? process.cwd(), target);
    const data = await admin.exportUsers({ loginId: user?.toLowerCase(), withText: rest.includes("--with-text") });
    writeFileSync(file, JSON.stringify({ exported_at: new Date().toISOString(), users: data }, null, 2), { flag: "wx", mode: 0o600 });
    console.log(`${data.length}명을 ${file}에 저장했습니다. 저장소에 커밋하지 마세요.`);
  } else if (command === "reset-password") {
    if (!target) return usageExit("아이디를 적어 주세요");
    const password = tempPassword();
    await createAccountStore(db).setPassword(target.toLowerCase(), await hashPassword(password));
    console.log(`${target}의 임시 비밀번호: ${password}  (지금 한 번만 보입니다. 본인에게만 전하세요)`);
  } else if (command === "delete-user") {
    if (!target) return usageExit("아이디를 적어 주세요");
    if (option("--yes") !== target) return usageExit(`되돌릴 수 없습니다. 정말 지우려면 뒤에 --yes ${target} 를 붙이세요 (먼저 export로 백업 권장)`);
    await admin.deleteUser(target.toLowerCase());
    console.log(`${target}의 계정과 데이터를 지웠습니다.`);
  } else usageExit("명령: users | usage | errors [개수] | export <파일> [--user 아이디] [--with-text] | reset-password <아이디> | delete-user <아이디> --yes <아이디>");
}

main()
  .catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
