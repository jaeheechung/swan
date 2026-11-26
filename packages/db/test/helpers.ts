import { createPrismaClient, type Db } from "../src/client";
import { LOCK_NAMESPACE } from "../src/lock";

export const testDbUrl = process.env["TEST_DATABASE_URL"];

export function createTestDb(): Db {
  return createPrismaClient(testDbUrl);
}

/** 모든 테이블 비우기 (마이그레이션 기록 제외) */
export async function truncateAll(db: Db) {
  const rows = await db.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  if (rows.length === 0) return;
  await db.$executeRawUnsafe(`TRUNCATE ${rows.map((r) => `"${r.tablename}"`).join(", ")} CASCADE`);
}

/**
 * 이 DB에서 SWAN 소유자 잠금(LOCK_NAMESPACE)을 기다리는 연결이 n개가 될 때까지 폴링합니다 (최대 timeoutMs).
 * 잠금 대기를 sleep으로 추측하지 않고 "대기 중"을 양성 신호로 확인하기 위함.
 * pg_locks는 클러스터 전체를 보여 주므로(로컬 Postgres는 dev DB와 공유) 이 DB·이 네임스페이스로 거릅니다.
 * (두 int4 키 형식: classid = key1, objid = key2, objsubid = 2)
 */
export async function waitForLockWaiters(db: Db, n: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = -1;
  while (Date.now() < deadline) {
    const [row] = await db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_locks
      WHERE locktype = 'advisory' AND NOT granted
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND classid = ${LOCK_NAMESPACE}::bigint::oid AND objsubid = 2`;
    last = row?.n ?? 0;
    if (last === n) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`잠금 대기자 수가 ${n}이 되지 않았습니다 (마지막 관측: ${last})`);
}

/** 밖에서 풀어 주는 약속 (잠금을 쥔 상태를 만들 때 사용) */
export function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
