/** 고정 일정 모으기·주 단위 (#211) */
import { describe, expect, it } from "vitest";
import { buildFixedEvents, mondayOf, parseFixedEventId, planWeeks, weekDays } from "./fixed-schedule";

const classes = [{ slot_id: "s1", name: "인공지능", place: "502호", weekday: 1, start_minute: 14 * 60, end_minute: 15 * 60 + 15 }];
const calendar = [
  { busy_id: "b1", start: "2026-12-02T10:00:00.000Z", end: "2026-12-02T11:00:00.000Z", title: "동아리" },
  { busy_id: "b2", start: "2026-12-20T10:00:00.000Z", end: "2026-12-20T11:00:00.000Z", title: null },
];

describe("buildFixedEvents", () => {
  it("수업을 날짜로 펼치고 기간 안 캘린더 일정과 시각 순으로 합친다", () => {
    const out = buildFixedEvents({ classes, calendar, from: "2026-11-30", to: "2026-12-06" });
    expect(out.map((e) => [e.kind, e.id, e.date, e.title])).toEqual([
      ["CLASS", "class:s1:2026-11-30", "2026-11-30", "인공지능"],
      ["CALENDAR", "cal:b1", "2026-12-02", "동아리"],
    ]);
    expect(out[0]).toMatchObject({ start: "2026-11-30T05:00:00.000Z", end: "2026-11-30T06:15:00.000Z", place: "502호", ref: "s1" });
  });

  it("제목 없는 캘린더 일정은 '캘린더 일정', 날짜별로 지운 수업은 빠진다", () => {
    const out = buildFixedEvents({ classes, calendar, from: "2026-12-14", to: "2026-12-20", excludedClasses: new Set(["s1|2026-12-14"]) });
    expect(out.map((e) => [e.id, e.title])).toEqual([["cal:b2", "캘린더 일정"]]);
  });
});

describe("주 단위", () => {
  it("월요일 찾기와 7일", () => {
    expect(mondayOf("2026-12-06")).toBe("2026-11-30"); // 일요일
    expect(mondayOf("2026-11-30")).toBe("2026-11-30");
    expect(mondayOf("2026-12-03")).toBe("2026-11-30");
    expect(weekDays("2026-11-30").at(-1)).toBe("2026-12-06");
  });

  it("이번 주 ~ 마지막 시험 주", () => {
    expect(planWeeks("2026-12-01", ["2026-12-14", "2026-12-09", null])).toEqual(["2026-11-30", "2026-12-07", "2026-12-14"]);
    expect(planWeeks("2026-12-01", [])).toEqual(["2026-11-30", "2026-12-07"]);
    expect(planWeeks("2026-12-01", ["2026-11-01"])).toEqual(["2026-11-30", "2026-12-07"]);
  });

  it("키 해석", () => {
    expect(parseFixedEventId("class:class_ab-1:2026-12-02")).toEqual({ kind: "CLASS", slot_id: "class_ab-1", date: "2026-12-02" });
    expect(parseFixedEventId("cal:busy_x")).toEqual({ kind: "CALENDAR", key: "busy_x" });
    expect(parseFixedEventId("cal:google:abc")).toEqual({ kind: "CALENDAR", key: "google:abc" });
    expect(parseFixedEventId("nope")).toBeNull();
    expect(parseFixedEventId("class:s1:2026-13-01")).toBeNull();
    expect(parseFixedEventId("class:s1:2026-02-30")).toBeNull();
  });
});
