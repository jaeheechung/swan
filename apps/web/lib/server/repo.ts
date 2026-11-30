/**
 * API 라우트가 쓰는 저장소·에이전트 (서버 전용)
 *
 * 라우트는 Prisma를 직접 다루지 않고 @swan/db 저장소 계층만 씁니다.
 * 구현 가정: 로그인 없이 데모 사용자 한 명 (DEMO_USER_ID). 사용자 조회는 resolveRequestUserId() 한 곳 (#87)
 */
import { createSwanAgent, type SwanAgent } from "@swan/agent";
import { createRepository, DEMO_USER_ID, DEMO_USER_NAME, getPrisma, type Repository } from "@swan/db";
import { type GuardedAgent, guardAgent } from "./agent-guard";
import { UnauthenticatedError } from "./auth";

let repo: Repository | undefined;
let agent: SwanAgent | undefined;
let demoUserReady: Promise<void> | undefined;

/** 프로세스당 하나 (DB 연결은 첫 요청 때 생김 → next build는 DB를 건드리지 않음) */
export function getRepo(): Repository {
  repo ??= createRepository(getPrisma());
  return repo;
}

/** mock 에이전트 + 출력 검증 래퍼. TODO(LLM 파트): 실제 LLM 구현으로 교체되면 그대로 따라감 */
export function getAgent(): SwanAgent {
  agent ??= createSwanAgent();
  return agent;
}

/**
 * LLM을 부르는 라우트용: 사용자당 호출 상한·호출 로그를 붙인 에이전트 (#85, agent-guard.ts).
 * 구현 가정: userId가 언제나 데모 사용자 한 명(currentUserId)이라 상한은 모든 방문자가 함께 쓰는 서비스 전체 상한
 *   (기본 시간당 30회, AGENT_CALL_LIMIT_PER_HOUR로 조정·0이면 끔). 로그인이 붙으면 세션 사용자별 상한이 됨.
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

/**
 * 이 요청의 사용자 ID를 알아내는 단 하나의 자리 (#87). null = 미로그인.
 * 구현 가정: 로그인 전이라 모든 방문자가 같은 데모 사용자 — 데이터뿐 아니라 에이전트 호출 상한(#85)도 함께 씀.
 *   방문자별 키(IP·쿠키)로 상한만 나누지 않음: 데이터가 이미 한 사용자로 공유되고, IP는 Vercel 밖에서 위조·학교 NAT로 공유되며,
 *   쿠키는 지우면 바로 우회됨.
 * TODO(백엔드 파트): #6 결정 후 세션 사용자 조회로 교체, 미로그인 401 — 여기서 세션(쿠키 등)을 읽어 app_user의 user_id를
 *   돌려주고, 세션이 없으면 null을 돌려주면 currentUserId()가 UnauthenticatedError(401)를 던짐. 라우트는 바꿀 필요 없음.
 */
async function resolveRequestUserId(): Promise<string | null> {
  return ensureDemoUser();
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
