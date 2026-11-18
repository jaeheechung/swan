import { applyProgress } from "@swan/contracts";

// 패키지 연결 확인용 엔드포인트: GET /api/health
export function GET() {
  return Response.json({ ok: true, sample: { "100→70%": applyProgress(100, 70) } });
}
