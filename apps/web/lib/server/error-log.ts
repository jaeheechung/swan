/**
 * 처리하지 못한 오류(5xx)에 참조 번호를 붙여 서버 로그와 DB에 남김 (#239). 참가자는 화면의 오류 번호만 알려 주면 됨.
 * 기록이 실패하거나 늦어도 응답은 나감. DB에는 메시지·본문을 남기지 않음(사용자 입력이 섞일 수 있음).
 */
import { randomBytes } from "node:crypto";
import { createAdminStore, getPrisma, type ServerErrorInput } from "@swan/db";
import { currentUserId } from "./repo";

const WAIT_MS = 2_000;
/** 사람이 불러 주기 쉬운 8자 */
export const newErrorRef = () => randomBytes(4).toString("hex").toUpperCase();

/** 오류 종류만 (메시지 제외). 예: PrismaClientKnownRequestError:P2028 */
export function errorKind(e: unknown): string {
  const o = (e && typeof e === "object" ? e : {}) as { name?: unknown; code?: unknown };
  const safe = (v: unknown) => (typeof v === "string" && /^[A-Za-z0-9_.-]{1,80}$/.test(v) ? v : null);
  return [safe(o.name) ?? "Unknown", safe(o.code)].filter(Boolean).join(":");
}

/** DB가 바쁘거나 잠깐 끊김: 트랜잭션·연결 대기 초과(P2028·P2024), 연결 실패(P1001·P1002·P1008·P1017) → 503, 다시 시도 */
export const isDbBusy = (e: unknown): boolean => ["P2028", "P2024", "P1001", "P1002", "P1008", "P1017"].includes(String((e as { code?: unknown } | null)?.code));

export async function logServerError(req: Request, e: unknown, ref: string, status: number): Promise<void> {
  const route = new URL(req.url).pathname;
  console.error(`[api] 처리하지 못한 에러 ref=${ref} ${req.method} ${route}`, e);
  await saveServerError(ref, req.method, route, status, e);
}

/**
 * 화면(서버 컴포넌트) 렌더링 중 처리하지 못한 오류 (instrumentation.ts의 onRequestError, #282).
 * 오류 화면(app/error.tsx)은 Next가 붙인 digest를 오류 번호로 보여 주므로 같은 값을 ref로 남김.
 */
export async function logRenderError(digest: string, method: string, path: string, e: unknown): Promise<void> {
  const route = path.split("?")[0] ?? path;
  console.error(`[page] 처리하지 못한 에러 ref=${digest} ${method} ${route}`, e);
  await saveServerError(digest, method, route, 500, e);
}

async function saveServerError(ref: string, method: string, route: string, status: number, e: unknown): Promise<void> {
  if (process.env["NODE_ENV"] === "test") return;
  const write = async () => {
    const user_id = await currentUserId().catch(() => null);
    const row: ServerErrorInput = { ref: ref.slice(0, 64), method, route: route.slice(0, 300), status, kind: errorKind(e), user_id };
    await createAdminStore(getPrisma()).recordServerError(row);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([write().catch(() => console.error(`[api] 오류 기록 저장 실패 ref=${ref}`)), new Promise((r) => (timer = setTimeout(r, WAIT_MS)))]);
  clearTimeout(timer);
}
