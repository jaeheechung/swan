/**
 * 요일별 공부 가능 시간(주간 패턴) 요청 형식과 저장·스케줄러 형식 변환 (F01 시간 조건, #92). 순수 계산 (DB·LLM 없음)
 *
 * - 입력: 월~일 중 요일 + 시작·종료 시각(HH:MM). 패턴 그대로 저장하고(weekly_availability_slot),
 *   날짜로 펼치는 일은 재계획 때마다 스케줄러가 함 (weeklyWindows, 설계 정리 D1) — 과목 추가·시험일 변경 뒤에도 기간이 맞음.
 * - 저장·스케줄러 표현은 요일 0=일요일 ~ 6=토요일, 자정부터 분(종료 1440 = 그날 끝). 화면·API는 "MON"·"HH:MM"을 씀.
 *
 * 구현 가정: 시간대는 한국 시간 고정 +09:00 (일광절약 없음) — 요일은 KST 날짜 기준 (§11 시간대 미정, 스케줄러와 같은 규칙).
 * 구현 가정: 자정을 넘는 구간(예: 23:00~01:00)은 받지 않음 — "~24:00" + 다음 요일 "00:00~"로 나눠 입력하면
 *   스케줄러가 맞닿은 구간을 이어 써서 자정을 걸친 60분 블록도 배치될 수 있음.
 * 날짜별 예외(특정 날만 빼기)는 따로 저장 (#145, /api/availability/unavailable → 스케줄러 manualUnavailable).
 */
import { z } from "zod";

export const WEEKDAYS = ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"] as const;
export type Weekday = (typeof WEEKDAYS)[number];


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

/** 구현 가정: 주간 패턴은 최대 168개 — 화면의 30분 칸을 한 칸씩 걸러 칠한 경우 (하루 24구간 × 7일, #263) */
export const WEEKLY_MAX_SLOTS = 168;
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

/** 구현 가정(#93): 캘린더 바쁜 구간은 한 번에 최대 1,000개 (시험 기간 동안 하루 여러 일정) */
export const CALENDAR_BUSY_MAX = 1000;

/** PUT /api/calendar/busy 본문 (#93): 캘린더에서 읽은 바쁜 구간 전체. 구간 규칙은 날짜 구간 직접 입력과 같음 */
export const CalendarBusyUpdate = z.object({ busy: z.array(DateWindow).max(CALENDAR_BUSY_MAX) });
export type CalendarBusyUpdate = z.infer<typeof CalendarBusyUpdate>;

// ───────────────────────── 형식 변환 ─────────────────────────

/** 저장·스케줄러 표현 (db WeeklyAvailabilitySlot과 같은 모양) */
export interface StoredWeeklySlot {
  weekday: number;
  start_minute: number;
  end_minute: number;
}

/** "MON"~"SUN" ↔ 0=일요일 ~ 6=토요일 */
const DAY_INDEX: Record<Weekday, number> = { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 };
const toMinute = (time: string) => {
  const [h, m] = time.split(":").map(Number) as [number, number];
  return h * 60 + m;
};
const toTime = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;

/** API 입력 → 저장 표현 ("24:00"은 1440) */
export function toStoredSlot(slot: WeeklySlot): StoredWeeklySlot {
  return { weekday: DAY_INDEX[slot.weekday], start_minute: toMinute(slot.start), end_minute: toMinute(slot.end) };
}

/** 저장 표현 → API 응답 (1440은 "24:00") */
export function fromStoredSlot(slot: StoredWeeklySlot): WeeklySlot {
  const weekday = WEEKDAYS.find((d) => DAY_INDEX[d] === slot.weekday)!;
  return { weekday, start: toTime(slot.start_minute), end: toTime(slot.end_minute) };
}

/** 저장 표현 → 스케줄러 입력 weeklyWindows */
export function toSchedulerWeekly(slot: StoredWeeklySlot): { weekday: number; startMinute: number; endMinute: number } {
  return { weekday: slot.weekday, startMinute: slot.start_minute, endMinute: slot.end_minute };
}
