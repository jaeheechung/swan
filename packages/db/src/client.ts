/**
 * Prisma Client 생성 (드라이버 어댑터: node-postgres)
 *
 * 앱 실행은 풀링(pooled) 연결 주소 DATABASE_URL을 씁니다.
 * (마이그레이션의 직접 연결 주소 DIRECT_URL은 prisma7.config.ts에서만 사용)
 * 서버리스(Vercel)에서는 함수 인스턴스마다 연결이 생기므로 풀 크기를 작게 둡니다.
 */
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/prisma/client";

export type Db = PrismaClient;

// 구현 가정: 인스턴스당 최대 연결 수 기본 5. 서버리스 배포(Vercel)에서는 DATABASE_POOL_MAX=3 정도로 낮춤 (docs/04-deploy.md)
const POOL_MAX = Number(process.env["DATABASE_POOL_MAX"]) || 5;

export function createPrismaClient(connectionString = process.env["DATABASE_URL"]): PrismaClient {
  if (!connectionString) {
    throw new Error("DATABASE_URL이 설정되지 않았습니다. 저장소 루트의 .env를 확인하세요 (cp .env.example .env).");
  }
  return new PrismaClient({ adapter: new PrismaPg({ connectionString, max: POOL_MAX }) });
}

const globalForPrisma = globalThis as unknown as { __swanPrisma?: PrismaClient };

/** 프로세스당 하나의 클라이언트 (개발 서버의 핫 리로드에서 연결이 쌓이지 않도록) */
export function getPrisma(): PrismaClient {
  globalForPrisma.__swanPrisma ??= createPrismaClient();
  return globalForPrisma.__swanPrisma;
}
