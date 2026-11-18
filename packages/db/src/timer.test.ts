import { describe, expect, it } from "vitest";
import { computeActiveSeconds, InvalidTimerTransitionError, nextStatus } from "./timer";

const at = (m: number) => new Date(Date.UTC(2026, 11, 1, 9, m)).toISOString();

describe("타이머 (F06)", () => {
  it("타이머를 정지·재개하고 추가시간 수행: 정지 시간 제외, 추가시간 포함, 중복 집계 없음", () => {
    // 0~30분 진행, 30~40분 정지, 40~75분 진행(60분 이후 추가시간 포함)
    const seconds = computeActiveSeconds([
      { type: "START", at: at(0) },
      { type: "PAUSE", at: at(30) },
      { type: "RESUME", at: at(40) },
      { type: "END", at: at(75) },
    ]);
    expect(seconds).toBe(65 * 60);
  });

  it("진행 중이면 현재 시각까지 센다", () => {
    expect(computeActiveSeconds([{ type: "START", at: at(0) }], at(12))).toBe(12 * 60);
  });

  it("종료 후에는 다시 시작할 수 없다", () => {
    expect(nextStatus("RUNNING", "END")).toBe("ENDED");
    expect(() => nextStatus("ENDED", "RESUME")).toThrow(InvalidTimerTransitionError);
    expect(() => nextStatus("RUNNING", "RESUME")).toThrow(InvalidTimerTransitionError);
  });
});
