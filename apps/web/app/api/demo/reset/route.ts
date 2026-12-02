// 데모 초기화: POST /api/demo/reset — 현재 사용자의 과목·가용시간·배정을 모두 지움
// 구현 가정(#87): 인증 없는 전체 삭제라 개발 환경 전용. 운영 빌드(NODE_ENV=production)에서는 404 —
//   발표·테스트 운영처럼 운영 빌드에서도 꼭 필요하면 SWAN_ALLOW_DEMO_RESET=1로 명시적으로 켬.
// TODO(백엔드 파트): 로그인 도입(#6) 후 제거하거나 계정 설정의 "내 데이터 지우기"로 옮김
import { handler } from "@/lib/server/http";
import { currentUserId, getRepo } from "@/lib/server/repo";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** 요청 시점에 판단 (빌드 시점 값으로 고정하지 않도록 process.env를 대괄호로 읽음) */
function demoResetAllowed(): boolean {
  return process.env["NODE_ENV"] !== "production" || process.env["SWAN_ALLOW_DEMO_RESET"] === "1";
}

export const POST = handler(async () => {
  // 존재를 드러내지 않도록 없는 경로와 같은 404
  if (!demoResetAllowed()) return Response.json({ error: { code: "NOT_FOUND", message: "찾을 수 없습니다" } }, { status: 404 });
  const userId = await currentUserId();
  await getRepo().resetUserData(userId);
  return Response.json({ ok: true });
});
