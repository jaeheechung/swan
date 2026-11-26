/** API 에러 → HTTP 응답 변환 (DB 불필요) */
import {
  CourseNotDeletableError,
  ExtraRequestInProgressError,
  LockTimeoutError,
  RequestIdReusedError,
  ReviewBlockError,
  SourceNotReplaceableError,
} from "@swan/db";
import { describe, expect, it } from "vitest";
import { toErrorResponse } from "./http";
import { CoreConflictStaleError, ExtraRequestLimitError, NotInConflictError } from "./planning";

const body = async (r: Response) => ((await r.json()) as { error: { code: string; message: string } }).error;
const counts = { sessions: 0, progress_records: 0, tasks: 0 };

describe("toErrorResponse", () => {
  it("과목 삭제 거부는 409이고 code로 이유를 구분, 잠금 대기 초과는 409 CONFLICT", async () => {
    const records = toErrorResponse(new CourseNotDeletableError("COURSE_HAS_RECORDS", { ...counts, sessions: 1 }));
    expect(records.status).toBe(409);
    expect(await body(records)).toMatchObject({ code: "COURSE_HAS_RECORDS", message: expect.stringContaining("실행 기록") });

    const blocks = toErrorResponse(new CourseNotDeletableError("COURSE_HAS_BLOCKS", { ...counts, tasks: 3 }));
    expect(blocks.status).toBe(409);
    expect((await body(blocks)).code).toBe("COURSE_HAS_BLOCKS");

    const lock = toErrorResponse(new LockTimeoutError());
    expect(lock.status).toBe(409);
    expect((await body(lock)).code).toBe("CONFLICT");
  });

  it("자료 교체 거부는 409이고 code(COURSE_HAS_BLOCKS·COURSE_HAS_RECORDS)를 그대로 쓴다 (#83)", async () => {
    const blocks = toErrorResponse(new SourceNotReplaceableError("COURSE_HAS_BLOCKS", { ...counts, tasks: 2 }));
    expect(blocks.status).toBe(409);
    expect(await body(blocks)).toMatchObject({ code: "COURSE_HAS_BLOCKS", message: expect.stringContaining("다시 제출") });

    const records = toErrorResponse(new SourceNotReplaceableError("COURSE_HAS_RECORDS", { ...counts, progress_records: 1 }));
    expect(records.status).toBe(409);
    expect((await body(records)).code).toBe("COURSE_HAS_RECORDS");
  });

  it("추가 요청: 처리 중·ID 재사용은 409이고 code로 구분, 상한 초과는 422 EXTRA_LIMIT(issues에 count·max) (#82)", async () => {
    const pending = toErrorResponse(new ExtraRequestInProgressError());
    expect(pending.status).toBe(409);
    expect((await body(pending)).code).toBe("REQUEST_IN_PROGRESS");

    const reused = toErrorResponse(new RequestIdReusedError());
    expect(reused.status).toBe(409);
    expect((await body(reused)).code).toBe("REQUEST_ID_REUSED");

    const limit = toErrorResponse(new ExtraRequestLimitError(11));
    expect(limit.status).toBe(422);
    expect(await limit.json()).toEqual({ error: { code: "EXTRA_LIMIT", message: expect.stringContaining("최대 10개"), issues: [{ count: 11, max: 10 }] } });
  });

  it("하루 정리 거부는 409이고 code(BLOCK_NOT_PAST·BLOCK_ALREADY_REVIEWED·TASK_COMPLETED·SESSION_ACTIVE)와 issues[block_id]를 돌려준다 (#88)", async () => {
    for (const code of ["BLOCK_NOT_PAST", "BLOCK_ALREADY_REVIEWED", "TASK_COMPLETED", "SESSION_ACTIVE"] as const) {
      const r = toErrorResponse(new ReviewBlockError(code, "blk_1"));
      expect(r.status).toBe(409);
      expect(await r.json()).toEqual({ error: { code, message: expect.stringContaining("blk_1"), issues: [{ block_id: "blk_1" }] } });
    }
  });

  it("핵심 충돌 선택: 지난 충돌은 409 CONFLICT_STALE, 두 과업이 아닌 과업은 400 NOT_IN_CONFLICT (#101)", async () => {
    const stale = toErrorResponse(new CoreConflictStaleError());
    expect(stale.status).toBe(409);
    expect((await body(stale)).code).toBe("CONFLICT_STALE");
    const notIn = toErrorResponse(new NotInConflictError("task_x"));
    expect(notIn.status).toBe(400);
    expect(await body(notIn)).toEqual({ code: "NOT_IN_CONFLICT", message: expect.stringContaining("task_x") });
  });
});
