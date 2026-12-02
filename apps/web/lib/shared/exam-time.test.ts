/** 시험 시작·종료 시각 입력 (#146) */
import { describe, expect, it } from "vitest";
import { examTimeBody, examTimeProblem, formatExamTimes, NO_TIMES, toExamTimes } from "./exam-time";

describe("시험 시각", () => {
  it("저장된 시각 → 한국 시각 두 칸 → 새 시험일의 같은 시각", () => {
    const t = toExamTimes("2026-12-14T04:45:00.000Z", "2026-12-14T06:15:00.000Z");
    expect(t).toEqual({ start: "13:45", end: "15:15" });
    expect(examTimeBody("2026-12-16", t)).toEqual({ exam_start_at: "2026-12-16T13:45:00+09:00", exam_end_at: "2026-12-16T15:15:00+09:00" });
    // UTC로는 같은 날 14:50이지만 한국 시각 23:50
    expect(toExamTimes(null, "2026-12-14T14:50:00.000Z")).toEqual({ start: "", end: "23:50" });
  });
  it("비우면 지우기(null)", () => {
    expect(examTimeBody("2026-12-16", NO_TIMES)).toEqual({ exam_start_at: null, exam_end_at: null });
  });
  it("둘 다 적거나 둘 다 비우고, 시작이 끝보다 빨라야 한다", () => {
    expect(examTimeProblem(NO_TIMES)).toBeNull();
    expect(examTimeProblem({ start: "13:45", end: "15:15" })).toBeNull();
    expect(examTimeProblem({ start: "13:45", end: "" })).toContain("둘 다");
    expect(examTimeProblem({ start: "", end: "15:15" })).toContain("둘 다");
    expect(examTimeProblem({ start: "15:15", end: "15:15" })).toContain("늦어야");
  });
  it("표시", () => {
    expect([formatExamTimes({ start: "13:45", end: "15:15" }), formatExamTimes({ start: "", end: "15:15" }), formatExamTimes(undefined)]).toEqual(["13:45–15:15", "15:15까지", ""]);
  });
});
