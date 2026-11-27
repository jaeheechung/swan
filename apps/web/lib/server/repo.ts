/**
 * API 라우트가 쓰는 저장소·에이전트 (서버 전용)
 *
 * 라우트는 Prisma를 직접 다루지 않고 @swan/db 저장소 계층만 씁니다.
 * 구현 가정: 로그인 없이 데모 사용자 한 명 (DEMO_USER_ID). TODO(백엔드 파트): 로그인 도입 시 세션 사용자로 교체
 */
import { createSwanAgent, type SwanAgent } from "@swan/agent";
import { createRepository, DEMO_USER_ID, DEMO_USER_NAME, getPrisma, type Repository } from "@swan/db";
import { guardAgent } from "./agent-guard";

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

/** LLM을 부르는 라우트용: 사용자당 호출 상한·호출 로그를 붙인 에이전트 (#85, agent-guard.ts) */
export function getGuardedAgent(userId: string): SwanAgent {
  return guardAgent(getAgent(), getRepo(), userId);
}

/** 데모 사용자를 프로세스당 한 번만 만들고 ID를 돌려줍니다. 실패하면 다음 요청에서 다시 시도 */
export async function currentUserId(): Promise<string> {
  demoUserReady ??= getRepo()
    .ensureUser(DEMO_USER_ID, DEMO_USER_NAME)
    .catch((e) => {
      demoUserReady = undefined;
      throw e;
    });
  await demoUserReady;
  return DEMO_USER_ID;
}
