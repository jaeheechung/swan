/** 시험일을 고칠 때 종료 시각 옮기기 (#225 ↔ #224) */
import { describe, expect, it } from "vitest";
import { shiftedExamEnd } from "./exam-end";

describe("shiftedExamEnd", () => {
  it("같은 한국 시각을 새 시험일로 옮긴다 (12/14 15:15 → 12/16 15:15)", () => {
    expect(shiftedExamEnd("2026-12-14T06:15:00.000Z", "2026-12-16")).toBe("2026-12-16T15:15:00+09:00");
  });
  it("한국 시각으로 자정 직전이어도 날짜를 잘못 옮기지 않는다 (UTC로는 같은 날 14:50)", () => {
    expect(shiftedExamEnd("2026-12-14T14:50:00.000Z", "2026-12-20")).toBe("2026-12-20T23:50:00+09:00");
  });
  it("종료 시각이 없으면 보내지 않는다", () => {
    expect(shiftedExamEnd(undefined, "2026-12-16")).toBeUndefined();
  });
});
