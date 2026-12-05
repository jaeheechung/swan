import { COURSE_NAME_MAX as DB_MAX } from "@swan/db";
import { describe, expect, it } from "vitest";
import { COURSE_NAME_MAX } from "./course-name";

describe("과목명 최대 길이 (#278)", () => {
  it("화면 maxLength와 서버 검증(@swan/db) 상한이 같음", () => {
    expect(COURSE_NAME_MAX).toBe(DB_MAX);
  });
});
