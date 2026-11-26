/**
 * 요일별 가용시간 → 날짜 구간 (#92) 순수 계산 테스트.
 * 서버 시간대와 무관함을 확인하려고 이 파일 동안 TZ를 UTC가 아닌 America/Los_Angeles로 바꿔 둡니다.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addDays,
  AvailabilityUpdate,
  CALENDAR_BUSY_MAX,
  CalendarBusyUpdate,
  expandWeeklyPattern,
  kstDateOf,
  kstToUtcIso,
  mergeIntervals,
  type PlanPeriod,
  resolvePlanPeriod,
  type WeeklySlot,
  weekdayOf,
} from "./weekly-availability";

const originalTz = process.env["TZ"];
beforeAll(() => {
  process.env["TZ"] = "America/Los_Angeles";
});
afterAll(() => {
  if (originalTz === undefined) delete process.env["TZ"];
  else process.env["TZ"] = originalTz;
});

const period = (from: string, until: string): PlanPeriod => ({ from, until, source: "EXAM_DATE" });
const slot = (weekday: WeeklySlot["weekday"], start: string, end: string): WeeklySlot => ({ weekday, start, end });
const win = (start: string, end: string) => ({ start: `${start}:00.000Z`, end: `${end}:00.000Z` });

describe("날짜 계산 (UTC + 고정 +09:00)", () => {
  it("테스트 프로세스의 로컬 시간대는 UTC가 아니다 (로컬 시간 API를 쓰면 아래 결과가 달라짐)", () => {
    expect(new Date("2026-11-30T12:00:00Z").getTimezoneOffset()).not.toBe(0);
  });

  it("kstDateOf: 14:59:59.999Z는 같은 날, 15:00Z는 다음 날", () => {
    expect(kstDateOf(new Date("2026-11-30T14:59:59.999Z"))).toBe("2026-11-30");
    expect(kstDateOf(new Date("2026-11-30T15:00:00.000Z"))).toBe("2026-12-01");
  });

  it("weekdayOf: 2026-11-30은 월요일, 12-01은 화요일", () => {
    expect(weekdayOf("2026-11-30")).toBe("MON");
    expect(weekdayOf("2026-12-01")).toBe("TUE");
    expect(weekdayOf("2026-12-06")).toBe("SUN");
  });

  it("addDays: 해 넘김·윤일", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDays("2028-02-29", 1)).toBe("2028-03-01");
    expect(addDays("2027-01-01", -1)).toBe("2026-12-31");
  });

  it("kstToUtcIso: 00:30은 전날 15:30Z, 24:00은 그날 15:00Z", () => {
    expect(kstToUtcIso("2026-12-01", "00:30")).toBe("2026-11-30T15:30:00.000Z");
    expect(kstToUtcIso("2026-11-30", "24:00")).toBe("2026-11-30T15:00:00.000Z");
    expect(kstToUtcIso("2026-11-30", "19:00")).toBe("2026-11-30T10:00:00.000Z");
  });

  it("mergeIntervals: 겹치거나 맞닿으면 합치고 시작 순으로", () => {
    expect(mergeIntervals([win("2026-12-01T12:00", "2026-12-01T13:00"), win("2026-12-01T10:00", "2026-12-01T12:00")])).toEqual([
      win("2026-12-01T10:00", "2026-12-01T13:00"),
    ]);
    expect(mergeIntervals([win("2026-12-01T10:00", "2026-12-01T11:00"), win("2026-12-01T11:30", "2026-12-01T12:00")])).toHaveLength(2);
  });
});

describe("expandWeeklyPattern", () => {
  it("월요일 19~22시 입력 한 번으로 계획 기간 내 각 월요일에 같은 구간", () => {
    const out = expandWeeklyPattern([slot("MON", "19:00", "22:00")], period("2026-11-30", "2026-12-19"), new Date("2026-11-30T09:00:00Z"));
    expect(out).toEqual([
      win("2026-11-30T10:00", "2026-11-30T13:00"),
      win("2026-12-07T10:00", "2026-12-07T13:00"),
      win("2026-12-14T10:00", "2026-12-14T13:00"),
    ]);
  });

  it("화요일 00:30 구간은 KST 화요일(UTC로는 월요일 15:30Z)에 생긴다", () => {
    const out = expandWeeklyPattern([slot("TUE", "00:30", "01:30")], period("2026-11-30", "2026-12-06"), new Date("2026-11-30T00:00:00Z"));
    expect(out).toEqual([win("2026-11-30T15:30", "2026-11-30T16:30")]);
  });

  it("자정 경계: 월 23~24시는 now 14:59Z면 남고 15:00Z면 끝난 구간이라 빠진다", () => {
    const slots = [slot("MON", "23:00", "24:00")];
    const p = period("2026-11-30", "2026-11-30");
    expect(expandWeeklyPattern(slots, p, new Date("2026-11-30T14:59:00Z"))).toEqual([win("2026-11-30T14:00", "2026-11-30T15:00")]);
    expect(expandWeeklyPattern(slots, p, new Date("2026-11-30T15:00:00Z"))).toEqual([]);
  });

  it("일부만 지난 구간은 통째로 남긴다 (지난 부분은 스케줄러가 now로 자름)", () => {
    const out = expandWeeklyPattern([slot("MON", "19:00", "22:00")], period("2026-11-30", "2026-11-30"), new Date("2026-11-30T11:30:00Z"));
    expect(out).toEqual([win("2026-11-30T10:00", "2026-11-30T13:00")]);
  });

  it("일 23~24시 + 월 00~01시는 자정을 걸친 한 구간으로 합친다", () => {
    const out = expandWeeklyPattern(
      [slot("SUN", "23:00", "24:00"), slot("MON", "00:00", "01:00")],
      period("2026-12-06", "2026-12-07"),
      new Date("2026-12-01T00:00:00Z"),
    );
    expect(out).toEqual([win("2026-12-06T14:00", "2026-12-06T16:00")]);
  });

  it("같은 요일의 중복·겹치는 구간은 합친다", () => {
    const out = expandWeeklyPattern(
      [slot("MON", "19:00", "21:00"), slot("MON", "20:00", "22:00"), slot("MON", "19:00", "21:00")],
      period("2026-11-30", "2026-11-30"),
      new Date("2026-11-30T00:00:00Z"),
    );
    expect(out).toEqual([win("2026-11-30T10:00", "2026-11-30T13:00")]);
  });

  it("입력하지 않은 요일에는 구간이 없고, 빈 패턴은 빈 결과", () => {
    const p = period("2026-11-30", "2026-12-06");
    const now = new Date("2026-11-30T00:00:00Z");
    const out = expandWeeklyPattern([slot("WED", "09:00", "10:00"), slot("SAT", "14:00", "16:00")], p, now);
    expect(out).toEqual([win("2026-12-02T00:00", "2026-12-02T01:00"), win("2026-12-05T05:00", "2026-12-05T07:00")]);
    expect(expandWeeklyPattern([], p, now)).toEqual([]);
  });

  it("최대 경우: 28구간이 모두 한 요일 × 120일(그 요일 18번) → 504구간", () => {
    const hhmm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
    // 50분 간격으로 30분씩 — 서로 겹치거나 맞닿지 않아 합쳐지지 않음
    const slots = Array.from({ length: 28 }, (_, i) => slot("MON", hhmm(i * 50), hhmm(i * 50 + 30)));
    const p = period("2026-11-30", addDays("2026-11-30", 119));
    expect(expandWeeklyPattern(slots, p, new Date("2026-11-29T00:00:00Z"))).toHaveLength(504);
  });
});

describe("resolvePlanPeriod", () => {
  const now = new Date("2026-11-30T11:30:00Z"); // KST 11-30 20:30

  it("시험일 12-20 → 오늘부터 12-19까지 (시험 당일 제외)", () => {
    expect(resolvePlanPeriod([{ exam_date: "2026-12-20" }], now)).toEqual({ from: "2026-11-30", until: "2026-12-19", source: "EXAM_DATE" });
  });

  it("시험이 여럿이면 가장 늦은 시험 기준", () => {
    expect(resolvePlanPeriod([{ exam_date: "2026-12-10" }, { exam_date: "2026-12-24" }, { exam_date: "2026-12-15" }], now).until).toBe("2026-12-23");
  });

  it("과목이 없거나 시험이 모두 지났으면 오늘부터 28일", () => {
    expect(resolvePlanPeriod([], now)).toEqual({ from: "2026-11-30", until: "2026-12-27", source: "DEFAULT" });
    expect(resolvePlanPeriod([{ exam_date: "2026-11-01" }], now).source).toBe("DEFAULT");
  });

  it("오늘이 시험일인 과목은 제외 — 다른 시험이 있으면 그 기준, 없으면 28일", () => {
    expect(resolvePlanPeriod([{ exam_date: "2026-11-30" }], now).source).toBe("DEFAULT");
    expect(resolvePlanPeriod([{ exam_date: "2026-11-30" }, { exam_date: "2026-12-05" }], now).until).toBe("2026-12-04");
  });

  it("시험이 내일이면 기간은 오늘 하루, 이미 끝난 구간은 빠진다", () => {
    const p = resolvePlanPeriod([{ exam_date: "2026-12-01" }], now);
    expect(p).toEqual({ from: "2026-11-30", until: "2026-11-30", source: "EXAM_DATE" });
    expect(expandWeeklyPattern([slot("MON", "09:00", "12:00"), slot("MON", "19:00", "22:00")], p, now)).toEqual([
      win("2026-11-30T10:00", "2026-11-30T13:00"),
    ]);
  });

  it("시험이 200일 뒤면 최대 120일로 자른다", () => {
    expect(resolvePlanPeriod([{ exam_date: addDays("2026-11-30", 200) }], now)).toEqual({
      from: "2026-11-30",
      until: addDays("2026-11-30", 119),
      source: "HORIZON",
    });
  });

  it("오늘은 KST 날짜 기준 (UTC 15:00 이후는 다음 날)", () => {
    expect(resolvePlanPeriod([], new Date("2026-11-30T15:00:00Z")).from).toBe("2026-12-01");
  });
});

describe("요청 스키마 (AvailabilityUpdate)", () => {
  const ok = (body: unknown) => AvailabilityUpdate.safeParse(body).success;

  it("기존 windows 형식은 그대로 통과, {windows: []}·{weekly: []}도 통과", () => {
    expect(ok({ windows: [{ start: "2026-12-01T19:00:00+09:00", end: "2026-12-01T22:00:00+09:00" }] })).toBe(true);
    expect(ok({ windows: [] })).toBe(true);
    expect(ok({ weekly: [] })).toBe(true);
    expect(ok({ weekly: [{ weekday: "MON", start: "19:00", end: "22:00" }, { weekday: "SUN", start: "23:00", end: "24:00" }] })).toBe(true);
  });

  it("빈 본문, windows와 weekly 둘 다 보내면 거부", () => {
    expect(ok({})).toBe(false);
    expect(ok({ windows: [], weekly: [] })).toBe(false);
  });

  it("windows는 시작 < 종료, 최대 500개 (기존 규칙)", () => {
    const w = { start: "2026-12-01T19:00:00Z", end: "2026-12-01T22:00:00Z" };
    expect(ok({ windows: [{ start: w.end, end: w.start }] })).toBe(false);
    expect(ok({ windows: Array.from({ length: 500 }, () => w) })).toBe(true);
    expect(ok({ windows: Array.from({ length: 501 }, () => w) })).toBe(false);
  });

  it("자정을 넘는 23:00~01:00, 같은 시각, 시작 24:00, 7:00, 소문자 요일, 다른 키는 거부", () => {
    const bad = (s: object) => ok({ weekly: [{ weekday: "MON", start: "19:00", end: "22:00", ...s }] });
    expect(bad({ start: "23:00", end: "01:00" })).toBe(false);
    expect(bad({ start: "19:00", end: "19:00" })).toBe(false);
    expect(bad({ start: "24:00", end: "24:00" })).toBe(false);
    expect(bad({ start: "7:00" })).toBe(false);
    expect(bad({ end: "24:30" })).toBe(false);
    expect(bad({ weekday: "mon" })).toBe(false);
    expect(bad({ date: "2026-12-01" })).toBe(false);
  });

  it("자정을 넘는 구간의 오류 메시지는 나눠 입력하라고 안내", () => {
    const r = AvailabilityUpdate.safeParse({ weekly: [{ weekday: "MON", start: "23:00", end: "01:00" }] });
    expect(r.success).toBe(false);
    expect(r.error!.issues[0]!.message).toContain("24:00");
  });

  it("weekly는 최대 28개", () => {
    const s = { weekday: "MON", start: "19:00", end: "22:00" };
    expect(ok({ weekly: Array.from({ length: 28 }, () => s) })).toBe(true);
    expect(ok({ weekly: Array.from({ length: 29 }, () => s) })).toBe(false);
  });
});

describe("CalendarBusyUpdate (#93)", () => {
  it("바쁜 구간 배열을 받고, 비우기([])도 허용", () => {
    expect(CalendarBusyUpdate.parse({ busy: [] })).toEqual({ busy: [] });
    expect(CalendarBusyUpdate.parse({ busy: [{ start: "2026-12-07T20:00:00+09:00", end: "2026-12-07T21:00:00+09:00" }] }).busy).toHaveLength(1);
  });

  it("busy 없음·순서가 뒤집힌 구간·상한 초과는 거부", () => {
    expect(CalendarBusyUpdate.safeParse({}).success).toBe(false);
    expect(CalendarBusyUpdate.safeParse({ busy: [{ start: "2026-12-07T21:00:00Z", end: "2026-12-07T20:00:00Z" }] }).success).toBe(false);
    const one = { start: "2026-12-07T20:00:00Z", end: "2026-12-07T21:00:00Z" };
    expect(CalendarBusyUpdate.safeParse({ busy: Array.from({ length: CALENDAR_BUSY_MAX + 1 }, () => one) }).success).toBe(false);
  });
});
