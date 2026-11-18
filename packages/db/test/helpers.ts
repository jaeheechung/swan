import { createPrismaClient, type Db } from "../src/client";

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
