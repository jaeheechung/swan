/** 시험일 범위 (#233) */
import { describe, expect, it } from "vitest";
import { examDateProblem, examDateRange } from "./exam-range";

const now = new Date("2026-12-02T16:00:00Z"); // 한국 12/3 01:00

describe("시험일 범위", () => {
  it("한국 날짜 기준 5년 전 ~ 2년 뒤", () => {
    expect(examDateRange(now)).toEqual({ min: "2021-12-04", max: "2028-12-02" });
  });
  it("경계는 되고, 먼 미래 오타(2999·9999년)는 안 된다", () => {
    expect(examDateProblem("2028-12-02", now)).toBeNull();
    expect(examDateProblem("2021-12-04", now)).toBeNull();
    for (const d of ["2028-12-03", "2021-12-03", "2999-12-14", "9999-12-31"]) expect(examDateProblem(d, now), d).toContain("2028-12-02");
  });
});
