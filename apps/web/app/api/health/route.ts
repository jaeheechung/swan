// 상태 확인: GET /api/health → 200 { ok: true, db: "ok", last_migration } / DB에 못 닿거나(3초) 실패한 마이그레이션이 있으면 503 (#239)
//  코드가 기대하는 마이그레이션까지 적용됐는지는 last_migration을 저장소의 마지막 마이그레이션 이름과 비교
//  로그인 없이 부를 수 있으므로 사용자 정보는 담지 않음
import { applyProgress } from "@swan/contracts";
import { createAdminStore, getPrisma } from "@swan/db";

// 요청마다 DB를 확인하므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  const sample = { "100→70%": applyProgress(100, 70) };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // 연결이 거부되지 않고 응답만 없을 때도 오래 멈추지 않게 3초까지만
    const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("DB 응답 시간 초과")), 3_000)));
    const h = await Promise.race([createAdminStore(getPrisma()).health(), late]);
    const ok = h.failed_migrations === 0;
    return Response.json({ ok, db: "ok", ...h, sample }, { status: ok ? 200 : 503 });
  } catch (e) {
    console.error("[health] DB 확인 실패", e);
    return Response.json({ ok: false, db: "down", sample }, { status: 503 });
  } finally {
    clearTimeout(timer);
  }
}
