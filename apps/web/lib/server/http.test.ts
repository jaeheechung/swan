/** API 에러 → HTTP 응답 변환 (DB 불필요) */
import { CourseNotDeletableError, LockTimeoutError } from "@swan/db";
import { describe, expect, it } from "vitest";
import { toErrorResponse } from "./http";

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
});
