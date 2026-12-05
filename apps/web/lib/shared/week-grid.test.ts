import { describe, expect, it } from "vitest";
import { AvailabilityUpdate, WEEKLY_MAX_SLOTS } from "./weekly-availability";
import { emptyWeek, SLOTS, weekFromWeekly, weeklyFromWeek, withCell } from "./week-grid";

describe("칸 하나 켜고 끄기 (#277 키보드 토글)", () => {
  it("빈 칸을 켜고, 켠 칸을 끈다 — 다른 칸과 원본은 그대로", () => {
    const week = emptyWeek();
    const on = withCell(week, 2, 38, true, false)!;
    expect(on[2]![38]).toBe(true);
    expect(on.flat().filter(Boolean)).toHaveLength(1);
    expect(week[2]![38]).toBe(false);
    expect(withCell(on, 2, 38, false, false)![2]![38]).toBe(false);
  });

  it("이미 같은 값이면 null (바뀔 것 없음)", () => {
    expect(withCell(emptyWeek(), 0, 0, false, false)).toBeNull();
  });

  it("수업 칸은 새로 칠하지 않지만, 예전에 칠한 수업 칸은 지울 수 있다", () => {
    expect(withCell(emptyWeek(), 1, 20, true, true)).toBeNull();
    const painted = emptyWeek();
    painted[1]![20] = true;
    expect(withCell(painted, 1, 20, false, true)![1]![20]).toBe(false);
  });
});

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
