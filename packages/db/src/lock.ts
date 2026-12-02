/**
 * 사용자 단위 쓰기 직렬화 (#84)
 *
 * 같은 사용자(ownerId)의 재계획·쓰기 요청을 Postgres 트랜잭션 수준 advisory 잠금으로 한 줄로 세웁니다.
 * - 구현 가정: 동시 요청은 병합하지 않고 직렬화 (§11 "중복 호출 병합" 미정). 재계획은 코드라 결정적이어서
 *   순서대로 다시 해도 결과가 같습니다.
 * - 잠금은 커밋·롤백 때 자동으로 풀리므로(xact 수준) 다음 대기자는 앞 요청이 커밋한 내용을 모두 본 뒤 읽습니다.
 *   세션 수준 pg_advisory_lock은 연결 풀러(PgBouncer transaction 모드)에서 다른 요청으로 새어 나가므로 쓰지 않습니다.
 * - LLM 호출처럼 오래 걸리는 일은 잠금 밖에서 하고, 잠금 안에서는 DB 읽기·스케줄러 계산·저장만 합니다.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Db } from "./client";
import { LockTimeoutError, RepositoryError } from "./errors";
import type { Prisma } from "./generated/prisma/client";

export type Tx = Prisma.TransactionClient;

/**
 * advisory 잠금의 첫 번째 키 (두 int4 키 형식). 다른 기능·확장이 advisory 잠금을 쓰더라도 겹치지 않게 함.
 * 구현 가정: 0x5357414E = "SWAN". 두 번째 키는 DB의 hashtext(ownerId) — 해시가 겹치면 다른 사용자가
 * 불필요하게 기다릴 뿐 정합성 문제는 없음.
 */
export const LOCK_NAMESPACE = 0x5357414e;
/**
 * 에이전트 호출 상한 확인+예약(#85) 전용 첫 번째 키. 쓰기 잠금(LOCK_NAMESPACE)과 따로 둬서
 * 재계획이 잠금을 오래 쥐고 있어도 호출 예약이 기다리지 않게 함. 구현 가정: 0x53574143 = "SWAC"
 */
export const AGENT_CALL_LOCK_NAMESPACE = 0x53574143;

export interface ExclusiveOptions {
  /** 잠금 대기 상한(ms). 넘으면 LockTimeoutError(409) */
  lockTimeoutMs?: number;
  /** 트랜잭션 전체 시간 상한(ms). 잠금 대기 시간도 포함 */
  timeoutMs?: number;
  /** 풀에서 연결을 얻기까지 기다리는 상한(ms) */
  maxWaitMs?: number;
}

/**
 * 구현 가정: 잠금 대기 5초(초과 시 409) / 트랜잭션 15초(Prisma 기본 5초에서 상향) / 연결 대기 5초(기본 2초).
 * LLM이 잠금 밖이라 잠금 안 작업은 수십~수백 ms. 대기자가 연결을 쥔 채 기다리므로 연결 대기를 늘림.
 */
export const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
export const DEFAULT_TX_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_WAIT_MS = 5_000;
// 트랜잭션 시간 초과·연결 대기 초과(Prisma P2028)는 API에서 503 BUSY로 바꿈 (apps/web/lib/server/error-log.ts isDbBusy, #239)

/**
 * 지금 비동기 흐름이 잠금 안인지 표시. 잠금 안에서 바깥 저장소를 실수로 쓰면
 * (쓰기: 같은 키를 다른 연결이 기다리는 자기 교착, 조회: 커밋 전 내용을 못 보는 낡은 읽기 + 두 번째 연결 사용)
 * 즉시 RepositoryError로 알리는 데 씁니다.
 */
export const lockContext = new AsyncLocalStorage<{ ownerId: string }>();

export const NESTED_LOCK_MESSAGE = "runExclusive 안에서는 바깥 저장소 대신 넘겨받은 저장소(r)를 쓰세요";

/** Postgres 55P03(lock_not_available)인지 — 드라이버 어댑터 에러 형태가 버전마다 달라 code·meta·cause·메시지를 모두 봄 */
export function isLockTimeout(e: unknown, depth = 0): boolean {
  if (!e || typeof e !== "object" || depth > 5) return false;
  const o = e as Record<string, unknown>;
  for (const key of ["code", "originalCode"]) if (o[key] === "55P03") return true;
  if (typeof o["message"] === "string" && /55P03|lock timeout/i.test(o["message"])) return true;
  return ["meta", "cause", "driverAdapterError"].some((k) => isLockTimeout(o[k], depth + 1));
}

/**
 * ownerId 잠금을 잡은 한 트랜잭션 안에서 fn을 실행합니다.
 *
 * 격리 수준은 기본(READ COMMITTED) 그대로 둡니다 — isolationLevel을 넘기지 마세요.
 * READ COMMITTED는 문장마다 새 스냅샷이라 잠금을 얻은 뒤 첫 읽기가 앞 요청의 커밋을 봅니다.
 * REPEATABLE READ·SERIALIZABLE이면 스냅샷이 트랜잭션 첫 문장(set_config)에서 잡혀, 잠금을 기다린 뒤에도
 * 앞 요청의 커밋을 못 봐 직렬화가 무의미해집니다.
 */
export async function lockedTransaction<T>(
  db: Db,
  ownerId: string,
  fn: (tx: Tx) => Promise<T>,
  opts: ExclusiveOptions = {},
  namespace: number = LOCK_NAMESPACE,
): Promise<T> {
  if (lockContext.getStore()) throw new RepositoryError(NESTED_LOCK_MESSAGE);
  const lockTimeoutMs = opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  return db.$transaction(
    async (tx) => {
      // 트랜잭션 로컬 설정 (커밋·롤백 후 원래 값으로 돌아감)
      await tx.$queryRaw`SELECT set_config('lock_timeout', ${`${Math.max(1, Math.floor(lockTimeoutMs))}ms`}, true)`;
      try {
        await tx.$queryRaw`SELECT 1 AS ok FROM pg_advisory_xact_lock(${namespace}::int4, hashtext(${ownerId}::text))`;
      } catch (e) {
        if (isLockTimeout(e)) throw new LockTimeoutError();
        throw e;
      }
      return lockContext.run({ ownerId }, () => fn(tx));
    },
    { timeout: opts.timeoutMs ?? DEFAULT_TX_TIMEOUT_MS, maxWait: opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS },
  );
}
