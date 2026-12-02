/**
 * API 라우트가 쓰는 저장소·에이전트 (서버 전용)
 *
 * 라우트는 Prisma를 직접 다루지 않고 @swan/db 저장소 계층만 씁니다.
 * 사용자는 로그인 세션(#87)에서만 알아냄 — resolveRequestUserId() 한 곳. 로컬 개발은 로그인 없이 데모 사용자도 됨
 */
import { createSwanAgent, type SwanAgent } from "@swan/agent";
import { type AccountStore, createAccountStore, createRepository, DEMO_USER_ID, DEMO_USER_NAME, getPrisma, type LoginUser, type Repository } from "@swan/db";
import { cookies } from "next/headers";
import { loginRequired, SESSION_COOKIE } from "@/lib/shared/auth-rules";
import { type GuardedAgent, guardAgent } from "./agent-guard";
import { UnauthenticatedError } from "./auth";
import { tokenHash } from "./login";

let repo: Repository | undefined;
let accounts: AccountStore | undefined;
let agent: SwanAgent | undefined;
let demoUserReady: Promise<void> | undefined;

/** 프로세스당 하나 (DB 연결은 첫 요청 때 생김 → next build는 DB를 건드리지 않음) */
export function getRepo(): Repository {
  repo ??= createRepository(getPrisma());
  return repo;
}

/** 로그인 계정·세션 저장소 (#87) */
export function getAccounts(): AccountStore {
  accounts ??= createAccountStore(getPrisma());
  return accounts;
}

/** mock 에이전트 + 출력 검증 래퍼. TODO(LLM 파트): 실제 LLM 구현으로 교체되면 그대로 따라감 */
export function getAgent(): SwanAgent {
  agent ??= createSwanAgent();
  return agent;
}

/**
 * LLM을 부르는 라우트용: 사용자당 호출 상한·호출 로그를 붙인 에이전트 (#85, agent-guard.ts).
 * 로그인 사용자마다 상한(기본 시간당 30회, AGENT_CALL_LIMIT_PER_HOUR로 조정·0이면 끔). 서비스 전체 상한은 없음.
 */
export function getGuardedAgent(userId: string): GuardedAgent {
  return guardAgent(getAgent(), getRepo(), userId);
}

/** 데모 사용자를 프로세스당 한 번만 만들고 ID를 돌려줍니다. 실패하면 다음 요청에서 다시 시도. */
async function ensureDemoUser(): Promise<string> {
  demoUserReady ??= getRepo()
    .ensureUser(DEMO_USER_ID, DEMO_USER_NAME)
    .catch((e) => {
      demoUserReady = undefined;
      throw e;
    });
  await demoUserReady;
  return DEMO_USER_ID;
}

/** 이 요청의 세션 쿠키 값 (없으면 null) */
export async function sessionToken(): Promise<string | null> {
  return (await cookies()).get(SESSION_COOKIE)?.value || null;
}

/** 세션 쿠키의 사용자 (없거나 만료됐으면 null). 데모 사용자로 바꾸지 않음 */
export async function sessionUser(): Promise<LoginUser | null> {
  const token = await sessionToken();
  return token ? getAccounts().sessionUser(tokenHash(token), new Date()) : null;
}

/**
 * 이 요청의 사용자 ID를 알아내는 단 하나의 자리 (#87). null = 미로그인.
 * 운영 빌드는 세션이 없으면 언제나 null(401). 로컬 개발만 데모 사용자로 이어 감 (auth-rules.ts loginRequired)
 */
async function resolveRequestUserId(): Promise<string | null> {
  const user = await sessionUser();
  if (user) return user.user_id;
  return loginRequired() ? null : ensureDemoUser();
}

/**
 * API 라우트가 쓰는 현재 사용자 ID. 모든 저장소 호출의 ownerId는 이 값만 씀 (요청 본문·경로의 사용자 ID를 믿지 않음).
 * 미로그인이면 UnauthenticatedError → http.ts가 401로 응답.
 */
export async function currentUserId(): Promise<string> {
  const userId = await resolveRequestUserId();
  if (!userId) throw new UnauthenticatedError();
  return userId;
}
