/**
 * 요일별 공부 가능 시간(주간 패턴) → 실제 날짜 가용구간 (F01 시간 조건, #92). 순수 계산 (DB·LLM 없음)
 *
 * - 입력: 월~일 중 요일 + 시작·종료 시각(HH:MM). 계획 기간 안의 해당 요일마다 같은 구간을 만든다.
 * - 저장은 지금처럼 실제 날짜 구간(AvailabilityWindow)만 — 패턴 자체는 저장하지 않음 (마이그레이션 없음).
 * - 로컬 시간대 Date API(getDay·getDate·setDate·getHours 등)를 쓰지 않고 UTC 계산 + 고정 +09:00으로만 계산해
 *   서버 시간대(TZ)와 무관하게 같은 결과를 낸다.
 *
 * 구현 가정: 시간대는 한국 시간 고정 +09:00 (일광절약 없음) — 화면의 web/lib/client/format.ts와 같은 규칙 (§11 시간대 미정).
 *   요일은 KST 날짜 기준.
 * 구현 가정: 자정을 넘는 구간(예: 23:00~01:00)은 받지 않음 — "~24:00" + 다음 요일 "00:00~"로 나눠 입력하면
 *   만들 때 이어 붙여(mergeIntervals) 자정을 걸친 60분 블록도 배치될 수 있게 함.
 * 구현 가정: 날짜별 예외 입력(특정 날만 빼기·바꾸기)은 이번 범위 밖 (#92).
 */
import { z } from "zod";
import type { Interval } from "./plan-math";

export const WEEKDAYS = ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

/** 구현 가정: 한국 시간 고정 오프셋 (분) */
export const KST_OFFSET_MINUTES = 540;
const DAY_MS = 86_400_000;

/** 시각 HH:MM (00:00~23:59) */
export const LocalTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "HH:MM 형식(00:00~23:59)이어야 합니다");
/** 종료 시각은 자정(24:00)까지 허용 */
export const LocalEndTime = z.union([LocalTime, z.literal("24:00")], { error: "HH:MM 형식(00:00~24:00)이어야 합니다" });

export const WeeklySlot = z
  .strictObject({ weekday: z.enum(WEEKDAYS), start: LocalTime, end: LocalEndTime })
  // HH:MM은 문자열 비교가 시각 비교와 같음 ("24:00"이 가장 큼)
  .refine((s) => s.start < s.end, {
    message: "시작 시각이 종료 시각보다 빨라야 합니다. 자정을 넘기면 ~24:00과 다음 요일 00:00~으로 나눠 입력하세요",
  });
export type WeeklySlot = z.infer<typeof WeeklySlot>;

/** 날짜 구간 하나 (기존 PUT /api/availability {windows}와 같은 규칙) */
export const DateWindow = z
  .object({ start: z.iso.datetime({ offset: true }), end: z.iso.datetime({ offset: true }) })
  .refine((w) => new Date(w.start) < new Date(w.end), "시작 시각이 종료 시각보다 빨라야 합니다");

/** 구현 가정: 주간 패턴은 최대 28개 (하루 4구간 × 7일) */
export const WEEKLY_MAX_SLOTS = 28;
/** 구현 가정: 날짜 구간 직접 입력은 한 번에 최대 500개 (기존 상한 그대로) */
export const WINDOWS_MAX = 500;

/**
 * PUT /api/availability 본문: windows(날짜 구간 직접 입력, 기존 형식) 또는 weekly(요일별 패턴) 중 정확히 하나.
 * {windows: []}·{weekly: []}는 가용시간 비우기, {}와 둘 다 보낸 요청은 400.
 */
export const AvailabilityUpdate = z
  .object({
    windows: z.array(DateWindow).max(WINDOWS_MAX).optional(),
    weekly: z.array(WeeklySlot).max(WEEKLY_MAX_SLOTS).optional(),
  })
  .refine((b) => (b.windows === undefined) !== (b.weekly === undefined), {
    message: "windows(날짜 구간)와 weekly(요일별 시간) 중 하나만 보내야 합니다",
  });
export type AvailabilityUpdate = z.infer<typeof AvailabilityUpdate>;

/** 구현 가정(#93): 캘린더 바쁜 구간은 한 번에 최대 1,000개 (계획 기간 최대 120일 × 하루 여러 일정) */
export const CALENDAR_BUSY_MAX = 1000;

/** PUT /api/calendar/busy 본문 (#93): 캘린더에서 읽은 바쁜 구간 전체. 구간 규칙은 날짜 구간 직접 입력과 같음 */
export const CalendarBusyUpdate = z.object({ busy: z.array(DateWindow).max(CALENDAR_BUSY_MAX) });
export type CalendarBusyUpdate = z.infer<typeof CalendarBusyUpdate>;

// ───────────────────────── 날짜 계산 (UTC + 고정 오프셋) ─────────────────────────

const parseDate = (date: string) => {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return Date.UTC(y, m - 1, d);
};
const formatDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** 시각 → 그 순간의 KST 날짜 YYYY-MM-DD */
export function kstDateOf(now: Date): string {
  return formatDate(now.getTime() + KST_OFFSET_MINUTES * 60_000);
}

/** 날짜 + n일 (달·해·윤일 넘김은 Date.UTC가 처리) */
export function addDays(date: string, n: number): string {
  return formatDate(parseDate(date) + n * DAY_MS);
}

/** 날짜의 요일 (달력 날짜 자체의 요일이라 시간대와 무관) */
export function weekdayOf(date: string): Weekday {
  // getUTCDay: 0=일 … 6=토
  return WEEKDAYS[(new Date(parseDate(date)).getUTCDay() + 6) % 7]!;
}

/** KST 날짜 + 시각(HH:MM, "24:00"은 다음 날 0시) → UTC ISO (…Z) */
export function kstToUtcIso(date: string, time: string): string {
  const [h, m] = time.split(":").map(Number) as [number, number];
  return new Date(parseDate(date) + (h * 60 + m - KST_OFFSET_MINUTES) * 60_000).toISOString();
}

/** 겹치거나 맞닿은 구간을 합칩니다. 결과는 시작 시각 순 */
export function mergeIntervals(intervals: Interval[]): Interval[] {
  const sorted = intervals
    .map((i) => ({ s: new Date(i.start).getTime(), e: new Date(i.end).getTime() }))
    .filter((i) => i.e > i.s)
    .sort((a, b) => a.s - b.s);
  const out: { s: number; e: number }[] = [];
  for (const i of sorted) {
    const last = out[out.length - 1];
    if (last && i.s <= last.e) last.e = Math.max(last.e, i.e);
    else out.push({ ...i });
  }
  return out.map((p) => ({ start: new Date(p.s).toISOString(), end: new Date(p.e).toISOString() }));
}

// ───────────────────────── 계획 기간·펼치기 ─────────────────────────

/** 구현 가정: 앞으로 볼 시험이 없을 때 계획 기간 28일 (오늘 포함) */
export const DEFAULT_PERIOD_DAYS = 28;
/** 구현 가정: 계획 기간은 최대 120일 (오늘 포함). 28구간 × 120일 안 같은 요일 최대 18번 = 저장 구간 최대 504개 */
export const MAX_PERIOD_DAYS = 120;

export interface PlanPeriod {
  /** 시작 KST 날짜 (오늘) */
  from: string;
  /** 마지막 KST 날짜 (포함) */
  until: string;
  /** EXAM_DATE: 가장 늦은 시험일 전날까지, DEFAULT: 시험이 없어 기본 28일, HORIZON: 시험이 멀어 최대 120일로 자름 */
  source: "EXAM_DATE" | "DEFAULT" | "HORIZON";
}

/**
 * 계획 기간 = 오늘(KST) ~ 앞으로 볼 시험 중 가장 늦은 시험일의 전날.
 * 구현 가정: 시험 당일은 계획 기간에 넣지 않음 ("시험일 0시 전까지만 배정" 규칙과 맞춤, §11 확정 시 다시 봄).
 *   오늘이 시험일인 과목은 이미 볼 시험으로 치고 제외. 앞으로의 시험이 없으면 오늘부터 28일, 최대 120일.
 * 구현 가정: 과목이 여럿이면 앞선 시험의 시험 당일에도 구간이 생김 — 그 과목의 시험일 뒤 배정 막기는 스케줄러 몫(#31).
 * 구현 가정: 시험일 형식은 모양만 검사(#76)되므로 2026-02-30 같은 값은 Date.UTC 규칙으로 다음 날로 넘어간 날짜로 계산.
 */
export function resolvePlanPeriod(courses: { exam_date: string }[], now: Date): PlanPeriod {
  const from = kstDateOf(now);
  const latest = courses
    .map((c) => c.exam_date)
    .filter((d) => d > from)
    .sort()
    .at(-1);
  const horizon = addDays(from, MAX_PERIOD_DAYS - 1);
  if (latest === undefined) return { from, until: addDays(from, DEFAULT_PERIOD_DAYS - 1), source: "DEFAULT" };
  const until = addDays(latest, -1);
  return until > horizon ? { from, until: horizon, source: "HORIZON" } : { from, until, source: "EXAM_DATE" };
}

/**
 * 기간 안 각 날짜에 그 요일의 패턴 구간을 만들어 UTC ISO 구간으로 돌려줍니다 (겹치거나 맞닿으면 합침).
 * 구현 가정: 이미 끝난 구간(end ≤ now)은 만들지 않고, 일부만 지난 구간은 통째로 둠 — 지난 부분은 스케줄러가 now로 자름(§9-11).
 */
export function expandWeeklyPattern(slots: WeeklySlot[], period: PlanPeriod, now: Date): Interval[] {
  const out: Interval[] = [];
  for (let date = period.from; date <= period.until; date = addDays(date, 1)) {
    const weekday = weekdayOf(date);
    for (const s of slots) {
      if (s.weekday !== weekday) continue;
      const w = { start: kstToUtcIso(date, s.start), end: kstToUtcIso(date, s.end) };
      if (new Date(w.end).getTime() > now.getTime()) out.push(w);
    }
  }
  return mergeIntervals(out);
}
