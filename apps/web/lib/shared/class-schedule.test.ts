/** 매주 수업(#209) → 날짜 구간 펼치기 (한국 시간) */
import { describe, expect, it } from "vitest";
import { classBusyForPlanning, exclusionKey, expandClasses, type WeeklyClass } from "./class-schedule";

const MON_FIN: WeeklyClass = { slot_id: "c1", name: "금융공학", place: "302호", weekday: 1, start_minute: 660, end_minute: 735 };
const WED_FIN: WeeklyClass = { ...MON_FIN, slot_id: "c2", weekday: 3 };

describe("expandClasses", () => {
  it("2026-11-30(월)~12-09(수): 월·수 수업을 한국 시각으로 펼친다", () => {
    const out = expandClasses([WED_FIN, MON_FIN], "2026-11-30", "2026-12-09");
    expect(out.map((o) => o.date)).toEqual(["2026-11-30", "2026-12-02", "2026-12-07", "2026-12-09"]);
    expect(out[0]).toMatchObject({ slot_id: "c1", start: "2026-11-30T02:00:00.000Z", end: "2026-11-30T03:15:00.000Z" });
  });

  it("날짜별로 지운 수업은 그날만 빠진다 (다음 주 같은 요일은 그대로)", () => {
    const out = expandClasses([WED_FIN], "2026-11-30", "2026-12-13", new Set([exclusionKey("c2", "2026-12-02")]));
    expect(out.map((o) => o.date)).toEqual(["2026-12-09"]);
  });

  it("범위가 뒤집혔거나 수업이 없으면 빈 배열", () => {
    expect(expandClasses([MON_FIN], "2026-12-10", "2026-12-01")).toEqual([]);
    expect(expandClasses([], "2026-12-01", "2026-12-10")).toEqual([]);
  });
});

describe("classBusyForPlanning", () => {
  it("어제부터 마지막 시험일까지", () => {
    const out = classBusyForPlanning([MON_FIN], "2026-12-01T03:00:00Z", ["2026-12-14", "2026-12-08"]);
    expect(out.map((o) => o.date)).toEqual(["2026-11-30", "2026-12-07", "2026-12-14"]);
  });
  it("과목이 없으면 오늘부터 2주", () => {
    const out = classBusyForPlanning([MON_FIN], "2026-11-30T00:00:00Z", []);
    expect(out.map((o) => o.date)).toEqual(["2026-11-30", "2026-12-07", "2026-12-14"]);
  });
});
