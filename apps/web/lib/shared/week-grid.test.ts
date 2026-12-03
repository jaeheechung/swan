import { describe, expect, it } from "vitest";
import { AvailabilityUpdate, WEEKLY_MAX_SLOTS } from "./weekly-availability";
import { emptyWeek, SLOTS, weekFromWeekly, weeklyFromWeek } from "./week-grid";

describe("한 주 시간표 ↔ 요일 패턴 (#263)", () => {
  it("월 19~22시, 일 23:30~24시가 요일 패턴이 되고 되돌리면 같다", () => {
    const week = emptyWeek();
    week[0]!.fill(true, 38, 44);
    week[6]!.fill(true, 47, 48);
    const weekly = weeklyFromWeek(week);
    expect(weekly).toEqual([
      { weekday: "MON", start: "19:00", end: "22:00" },
      { weekday: "SUN", start: "23:30", end: "24:00" },
    ]);
    expect(weekFromWeekly(weekly)).toEqual(week);
  });

  it("30분 칸을 가장 잘게 칠해도 저장 상한을 넘지 않는다", () => {
    const week = emptyWeek().map((day) => day.map((_, h) => h % 2 === 0));
    const weekly = weeklyFromWeek(week);
    expect(weekly).toHaveLength((SLOTS / 2) * 7);
    expect(weekly.length).toBeLessThanOrEqual(WEEKLY_MAX_SLOTS);
    expect(AvailabilityUpdate.safeParse({ weekly }).success).toBe(true);
  });

  it("칠한 칸이 없으면 빈 패턴(가용시간 비우기), 저장된 패턴이 없으면 null", () => {
    expect(weeklyFromWeek(emptyWeek())).toEqual([]);
    expect(weekFromWeekly([])).toBeNull();
  });
});
