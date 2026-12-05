import { describe, expect, it } from "vitest";
import { AvailabilityUpdate, WEEKLY_MAX_SLOTS } from "./weekly-availability";
import { emptyWeek, sameWeek, SLOTS, weekFromWeekly, weeklyFromWeek, weekNeedsSave } from "./week-grid";

describe("1단계를 떠날 때 시간표 저장 판정 (#272)", () => {
  const evenings = () => {
    const w = emptyWeek();
    for (const day of w) day.fill(true, 38, 44);
    return w;
  };

  it("저장된 요일 패턴이 없으면(기본값 매일 19~22시만 보이는 중) 단계 탭으로 떠나도 저장한다", () => {
    expect(weekNeedsSave(evenings(), null)).toBe(true);
  });

  it("저장된 패턴과 칸마다 같으면 다시 저장하지 않는다", () => {
    expect(weekNeedsSave(evenings(), evenings())).toBe(false);
  });

  it("칸 하나라도 바꿨으면 저장한다", () => {
    const changed = evenings();
    changed[2]![10] = true;
    expect(weekNeedsSave(changed, evenings())).toBe(true);
    expect(sameWeek(changed, evenings())).toBe(false);
  });

  it("아직 불러오는 중이면 저장하지 않는다 (불러온 값이 화면을 덮으므로)", () => {
    expect(weekNeedsSave(evenings(), undefined)).toBe(false);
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
