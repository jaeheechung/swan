import { describe, expect, it } from "vitest";
import { effectiveAvailability, listAvailableWindows } from "./dated-availability";
import { Course, Task } from "@swan/contracts";
import { schedule, type AvailabilityWindow } from "./index";

function subtractIntervals(windows: AvailabilityWindow[], busy: AvailabilityWindow[]) {
  return effectiveAvailability({ windows, busy, courses: [] }, 0).map((w) => ({
    start: new Date(w.start).toISOString(), end: new Date(w.end).toISOString(),
  }));
}

const w = (s: string, e: string) => ({ start: `2026-12-01T${s}:00.000Z`, end: `2026-12-01T${e}:00.000Z` });

describe("subtractIntervals", () => {
  it("실행 중 배정 구간을 가용시간에서 뺀다 (가운데·앞·뒤·여러 구간)", () => {
    expect(subtractIntervals([w("09:00", "13:00")], [w("10:00", "11:00")])).toEqual([w("09:00", "10:00"), w("11:00", "13:00")]);
    expect(subtractIntervals([w("09:00", "13:00")], [w("08:00", "09:30")])).toEqual([w("09:30", "13:00")]);
    expect(subtractIntervals([w("09:00", "13:00")], [w("12:30", "14:00")])).toEqual([w("09:00", "12:30")]);
    expect(subtractIntervals([w("09:00", "13:00"), w("14:00", "15:00")], [w("09:30", "10:00"), w("11:00", "14:30")])).toEqual([
      w("09:00", "09:30"),
      w("10:00", "11:00"),
      w("14:30", "15:00"),
    ]);
  });

  it("겹치지 않으면 그대로, 전부 덮이면 사라진다", () => {
    expect(subtractIntervals([w("09:00", "10:00")], [w("11:00", "12:00")])).toEqual([w("09:00", "10:00")]);
    expect(subtractIntervals([w("09:00", "10:00")], [w("08:00", "12:00")])).toEqual([]);
    expect(subtractIntervals([], [w("08:00", "12:00")])).toEqual([]);
  });

  it("오프셋이 있는 ISO 시각도 같은 순간으로 다룬다", () => {
    expect(subtractIntervals([{ start: "2026-12-01T19:00:00+09:00", end: "2026-12-01T22:00:00+09:00" }], [w("11:00", "12:00")])).toEqual([
      w("10:00", "11:00"),
      w("12:00", "13:00"),
    ]);
  });
});

const kst = (date: number, time: string) => `2026-12-${String(date).padStart(2, "0")}T${time}:00+09:00`;
const iso = (value: string) => new Date(value).toISOString();
const course = Course.parse({ course_id: "c1", name: "금융", exam_date: "2026-12-14" });
const learn = Task.parse({
  task_id: "a", series_id: "a", course_id: "c1", activity: "LEARN", round_no: 1, tier: "CORE", required_unit_ids: [],
  items: [{ item_id: "i", task_id: "a", scope_ref: { kind: "UNIT", id: "u1" }, order: 0 }],
});
const input = {
  now: kst(2, "00:00"), windows: [], courses: [course], tasks: [learn], estimatedMinutes: { a: 20 }, completedUnitIds: [],
  weeklyWindows: [{ weekday: 3, startMinute: 19 * 60, endMinute: 22 * 60 }],
  manualUnavailable: [{ start: kst(2, "19:00"), end: kst(2, "20:00") }],
};
const appointment = { start: kst(2, "19:30"), end: kst(2, "20:30") };

describe("주간 가용시간과 일회성 예외", () => {
  it("수동·Google 구간이 겹치면 둘 다 빼고, Google 약속을 취소해도 수동 예외를 보존한다", () => {
    const both = { ...input, busy: [appointment] };
    expect(schedule(both).blocks[0]?.start).toBe(iso(kst(2, "20:30")));
    expect(schedule(input).blocks[0]?.start).toBe(iso(kst(2, "20:00")));
    expect(effectiveAvailability(both, Date.parse(input.now))).toEqual([
      { start: Date.parse(kst(2, "20:30")), end: Date.parse(kst(2, "22:00")) },
      { start: Date.parse(kst(9, "19:00")), end: Date.parse(kst(9, "22:00")) },
    ]);
  });

  it("겹치는 주간·날짜 구간의 시간을 두 번 쓰지 않고, 일정 전체가 막히면 다음 주로 배정한다", () => {
    const thisWeek = { start: kst(2, "19:00"), end: kst(2, "22:00") };
    const windows = [thisWeek, thisWeek];
    expect(schedule({ ...input, windows, busy: [thisWeek] }).blocks[0]?.start).toBe(iso(kst(9, "19:00")));
    const available = effectiveAvailability({ ...input, windows }, Date.parse(input.now));
    expect(available.map((w) => (w.end - w.start) / 60_000)).toEqual([120, 180]);
  });

  it("전날 시작한 자정 통과 구간은 현재 이후만 쓰며 날짜별 예외를 넘어서 이어진다", () => {
    const now = kst(3, "00:15");
    const result = effectiveAvailability({
      windows: [], courses: [Course.parse({ ...course, exam_date: "2026-12-04" })],
      weeklyWindows: [{ weekday: 3, startMinute: 23 * 60, endMinute: 60 }],
      manualUnavailable: [{ start: kst(2, "23:50"), end: kst(3, "00:30") }],
    }, Date.parse(now));
    expect(result).toEqual([{ start: Date.parse(kst(3, "00:30")), end: Date.parse(kst(3, "01:00")) }]);
  });

  it("비연동 사용자와 기존 날짜별 입력 사용자의 배정에도 현재 시각과 수동 예외를 적용한다", () => {
    const result = schedule({
      ...input, now: kst(2, "20:15"), weeklyWindows: [],
      windows: [{ start: kst(2, "19:00"), end: kst(2, "21:00") }],
    });
    expect(result.blocks[0]?.start).toBe(iso(kst(2, "20:15")));
  });

  it("잘못된 요일·시각 구간으로 일정을 만들지 않는다", () => {
    for (const rule of [
      { weekday: 7, startMinute: 60, endMinute: 120 },
      { weekday: 2, startMinute: -1, endMinute: 120 },
      { weekday: 2, startMinute: 60, endMinute: 1441 },
      { weekday: 2, startMinute: 60, endMinute: 60 },
    ]) {
      expect(() => schedule({ ...input, weeklyWindows: [rule] })).toThrow(RangeError);
    }
  });
});

describe("listAvailableWindows (화면용, 설계 정리 D1)", () => {
  const course = { course_id: "c", name: "미적분", exam_date: "2026-12-04", priority_level: "NORMAL" } as Course;

  it("요일 패턴을 마지막 시험일까지 펼치고 날짜 구간과 합친다 (맞닿으면 하나로)", () => {
    // 2026-12-01은 화요일. 매주 화(2) 19~21시 + 그날 21~22시 날짜 구간
    const out = listAvailableWindows({
      windows: [{ start: "2026-12-01T21:00:00+09:00", end: "2026-12-01T22:00:00+09:00" }],
      weeklyWindows: [{ weekday: 2, startMinute: 19 * 60, endMinute: 21 * 60 }],
      courses: [course],
    }, "2026-12-01T09:00:00+09:00");
    expect(out).toEqual([{ start: "2026-12-01T10:00:00.000Z", end: "2026-12-01T13:00:00.000Z" }]);
  });

  it("과목이 없으면 요일 패턴은 펼치지 않고 날짜 구간만 돌려준다", () => {
    const windows = [{ start: "2026-12-01T10:00:00.000Z", end: "2026-12-01T11:00:00.000Z" }];
    expect(listAvailableWindows({ windows, weeklyWindows: [{ weekday: 2, startMinute: 0, endMinute: 60 }], courses: [] }, "2026-12-01T00:00:00Z")).toEqual(windows);
  });
});
