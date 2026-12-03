/**
 * 요일별 가용시간 요청 형식·변환 (#92, 설계 정리 D1) 순수 계산 테스트.
 * 날짜로 펼치는 규칙은 스케줄러(listAvailableWindows·weeklyWindows) 테스트에서 확인합니다.
 */
import { listAvailableWindows } from "@swan/scheduler";
import { describe, expect, it } from "vitest";
import { AvailabilityUpdate, CALENDAR_BUSY_MAX, CalendarBusyUpdate, fromStoredSlot, toSchedulerWeekly, toStoredSlot, type WeeklySlot } from "./weekly-availability";

const slot = (weekday: WeeklySlot["weekday"], start: string, end: string): WeeklySlot => ({ weekday, start, end });

describe("형식 변환 (API ↔ 저장·스케줄러)", () => {
  it("요일은 0=일요일 ~ 6=토요일, 시각은 자정부터 분, 24:00은 1440", () => {
    expect(toStoredSlot(slot("SUN", "00:00", "24:00"))).toEqual({ weekday: 0, start_minute: 0, end_minute: 1440 });
    expect(toStoredSlot(slot("MON", "19:00", "22:30"))).toEqual({ weekday: 1, start_minute: 1140, end_minute: 1350 });
    expect(toStoredSlot(slot("SAT", "07:05", "08:00"))).toEqual({ weekday: 6, start_minute: 425, end_minute: 480 });
  });

  it("저장 표현을 API 응답으로 되돌리면 입력과 같다", () => {
    for (const s of [slot("SUN", "23:00", "24:00"), slot("WED", "00:30", "01:00"), slot("FRI", "19:00", "22:00")]) {
      expect(fromStoredSlot(toStoredSlot(s))).toEqual(s);
    }
  });

  it("스케줄러 입력으로 바꾸면 월 19~22시가 계획 기간의 월요일마다 펼쳐진다 (KST)", () => {
    const course = { course_id: "c", name: "금융공학", exam_date: "2026-12-15", priority_level: "NORMAL" as const };
    const weeklyWindows = [toSchedulerWeekly(toStoredSlot(slot("MON", "19:00", "22:00")))];
    // 2026-11-30·12-07·12-14가 월요일. 시험일(12-15) 0시 전까지
    expect(listAvailableWindows({ windows: [], weeklyWindows, courses: [course] }, "2026-11-30T00:00:00Z")).toEqual([
      { start: "2026-11-30T10:00:00.000Z", end: "2026-11-30T13:00:00.000Z" },
      { start: "2026-12-07T10:00:00.000Z", end: "2026-12-07T13:00:00.000Z" },
      { start: "2026-12-14T10:00:00.000Z", end: "2026-12-14T13:00:00.000Z" },
    ]);
  });

  it("일 23~24시 + 월 00~01시는 자정을 걸친 한 구간으로 이어진다", () => {
    const course = { course_id: "c", name: "금융공학", exam_date: "2026-12-02", priority_level: "NORMAL" as const };
    const weeklyWindows = [slot("SUN", "23:00", "24:00"), slot("MON", "00:00", "01:00")].map((s) => toSchedulerWeekly(toStoredSlot(s)));
    expect(listAvailableWindows({ windows: [], weeklyWindows, courses: [course] }, "2026-11-29T00:00:00Z")).toEqual([
      { start: "2026-11-29T14:00:00.000Z", end: "2026-11-29T16:00:00.000Z" },
    ]);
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

  it("weekly는 최대 168개 (30분 칸을 가장 잘게 칠한 한 주)", () => {
    const s = { weekday: "MON", start: "19:00", end: "22:00" };
    expect(ok({ weekly: Array.from({ length: 168 }, () => s) })).toBe(true);
    expect(ok({ weekly: Array.from({ length: 169 }, () => s) })).toBe(false);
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
