// 화면 렌더링 중 처리하지 못한 오류도 API 오류(#239)처럼 오류 번호와 함께 남김 (#282).
// API 라우트는 lib/server/http.ts의 handler가 먼저 잡아 오류 번호를 붙이므로 보통 여기까지 오지 않음.
import type { Instrumentation } from "next";

export const onRequestError: Instrumentation.onRequestError = async (error, request) => {
  // DB 저장소(Prisma)는 Node 런타임에서만 불러옴
  if (process.env["NEXT_RUNTIME"] !== "nodejs") return;
  const digest = (error as { digest?: unknown } | null)?.digest;
  if (typeof digest !== "string" || !digest) return;
  const { logRenderError } = await import("./lib/server/error-log");
  await logRenderError(digest, request.method, request.path, error);
};
