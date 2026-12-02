/**
 * F02 대단원·중단원 이름 바꾸기·지우기 라우트 공통 (#229)
 *  PATCH {name} → 이름 바꾸기 (ID 그대로, 재계획 없음) → { chapters, units, problemSets, questions }
 *  DELETE → 지우기 (대단원이면 그 안의 중단원도). 계획·실행 기록이 있는 과목이면 409 COURSE_HAS_BLOCKS·COURSE_HAS_RECORDS
 */
import { z } from "zod";
import { handler, PathId, readJson } from "./http";
import { deleteCourseScope, renameCourseScope } from "./planning";
import { currentUserId, getRepo } from "./repo";

const Rename = z.object({ name: z.string().trim().min(1, "이름이 비어 있습니다").max(200, "이름은 200자 이하로 적어 주세요") }).strict();

type Params = Promise<Record<string, string>>;

export function scopeRoutes(kind: "CHAPTER" | "UNIT", idParam: string) {
  const ids = async (params: Params) => {
    const p = await params;
    return { courseId: PathId.parse(p.courseId), id: PathId.parse(p[idParam]) };
  };
  return {
    PATCH: handler(async (req, { params }: { params: Params }) => {
      const { courseId, id } = await ids(params);
      const { name } = await readJson(req, Rename);
      return Response.json(await renameCourseScope(getRepo(), await currentUserId(), courseId, { kind, id, name }));
    }),
    DELETE: handler(async (_req, { params }: { params: Params }) => {
      const { courseId, id } = await ids(params);
      return Response.json(await deleteCourseScope(getRepo(), await currentUserId(), courseId, { kind, id }));
    }),
  };
}
