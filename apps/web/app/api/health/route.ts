// 상태 확인: GET /api/health → 200 { ok: true, db: "ok", last_migration } / DB에 못 닿으면 503 { ok: false, db: "down" } (#239)
//  로그인 없이 부를 수 있으므로 사용자 정보는 담지 않음
import { applyProgress } from "@swan/contracts";
import { createAdminStore, getPrisma } from "@swan/db";

// 요청마다 DB를 확인하므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  const sample = { "100→70%": applyProgress(100, 70) };
  try {
    return Response.json({ ok: true, db: "ok", ...(await createAdminStore(getPrisma()).health()), sample });
  } catch (e) {
    console.error("[health] DB 확인 실패", e);
    return Response.json({ ok: false, db: "down", sample }, { status: 503 });
  }
}
