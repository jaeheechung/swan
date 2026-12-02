// F02 중단원 이름 바꾸기·지우기 (#229): PATCH·DELETE /api/courses/:courseId/units/:unitId — 규칙은 lib/server/scope-route.ts
import { scopeRoutes } from "@/lib/server/scope-route";

// 요청마다 DB를 읽으므로 정적 생성하지 않음 (next build가 DB에 접속하지 않도록)
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const { PATCH, DELETE } = scopeRoutes("UNIT", "unitId");
