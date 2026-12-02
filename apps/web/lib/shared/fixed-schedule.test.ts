/** 고정 일정 모으기·주 단위 (#211) */
import { describe, expect, it } from "vitest";
import { buildFixedEvents, mondayOf, parseFixedEventId, planWeeks, segmentOn, studyDayRange, weekDays } from "./fixed-schedule";

const classes = [{ slot_id: "s1", name: "인공지능", place: "502호", weekday: 1, start_minute: 14 * 60, end_minute: 15 * 60 + 15 }];
const calendar = [
  { busy_id: "b1", start: "2026-12-02T10:00:00.000Z", end: "2026-12-02T11:00:00.000Z", title: "동아리" },
  { busy_id: "b2", start: "2026-12-20T10:00:00.000Z", end: "2026-12-20T11:00:00.000Z", title: null },
];

describe("buildFixedEvents", () => {
  it("과목 시험일(당일 포함)부터 그 과목 수업은 전체 일정·주차 상세에 나오지 않는다 (#231)", () => {
    const fin = { slot_id: "fin", name: "금융공학개론", place: null, weekday: 1, start_minute: 600, end_minute: 675 };
    const eng = { slot_id: "eng", name: "중급영작문", place: null, weekday: 1, start_minute: 780, end_minute: 855 };
    const out = buildFixedEvents({ classes: [fin, eng], calendar: [], from: "2026-12-14", to: "2026-12-27", courses: [{ name: "금융공학", exam_date: "2026-12-21" }] });
    expect(out.map((e) => e.id)).toEqual(["class:fin:2026-12-14", "class:eng:2026-12-14", "class:eng:2026-12-21"]);
  });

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
  it("범위는 학습일(오전 6시 경계): 월 0~6시 일정은 지난주, 다음 월 0~6시 일정은 이번 주 일요일에 들어간다 (#217 리뷰)", () => {
    const night = [
      { busy_id: "monEarly", start: "2026-11-29T17:00:00.000Z", end: "2026-11-29T18:00:00.000Z", title: "월 02시" }, // 11-30(월) 02:00 KST
      { busy_id: "nextMonEarly", start: "2026-12-06T17:00:00.000Z", end: "2026-12-06T18:00:00.000Z", title: "다음 월 02시" }, // 12-07(월) 02:00 KST
    ];
    expect(buildFixedEvents({ classes: [], calendar: night, from: "2026-11-30", to: "2026-12-06" }).map((e) => e.ref)).toEqual(["nextMonEarly"]);
    expect(studyDayRange("2026-11-30", "2026-12-06")).toEqual([Date.parse("2026-11-30T06:00:00+09:00"), Date.parse("2026-12-07T06:00:00+09:00")]);
    // 새벽 1시 수업도 마지막 학습일(일요일)의 새벽으로 포함
    const late = [{ slot_id: "s2", name: "야간", place: null, weekday: 1, start_minute: 60, end_minute: 120 }];
    expect(buildFixedEvents({ classes: late, calendar: [], from: "2026-11-30", to: "2026-12-06" }).map((e) => e.date)).toEqual(["2026-12-07"]);
  });

  it("여러 학습일에 걸친 일정은 날마다 그 학습일 창(6시~다음 날 6시)으로 자른 구간", () => {
    const start = "2026-12-04T09:00:00.000Z"; // 금 18:00 KST
    const end = "2026-12-05T03:00:00.000Z"; // 토 12:00 KST
    expect(segmentOn(start, end, "2026-12-04")).toEqual([18 * 60, 30 * 60]);
    expect(segmentOn(start, end, "2026-12-05")).toEqual([6 * 60, 12 * 60]);
    expect(segmentOn(start, end, "2026-12-06")).toBeNull();
    // 새벽 5시에 시작하는 일정은 전날 학습일의 29시~
    expect(segmentOn("2026-12-04T20:00:00.000Z", "2026-12-04T22:00:00.000Z", "2026-12-04")).toEqual([29 * 60, 30 * 60]);
  });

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
