/**
 * @swan/db — Prisma 기반 저장소 계층 (백엔드)
 *
 * 앱 코드는 createRepository(getPrisma())만 쓰고, Prisma 모델을 직접 import하지 않습니다.
 */
export { createPrismaClient, getPrisma, type Db } from "./client";
export * from "./accounts";
export * from "./admin";
export * from "./repository";
export * from "./timer";
export * from "./types";
export * from "./demo";
