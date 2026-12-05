/**
 * 한 주 시간표 화면(월~일 × 30분 칸) ↔ 요일별 가용시간(PUT·GET /api/availability weekly) 변환. 순수 계산
 * 구현 가정: 가용시간은 30분 단위로 받음 (하루 48칸)
 */
import { WEEKDAYS, type WeeklySlot } from "./weekly-availability";

export const SLOTS = 48;
export const SLOT_MIN = 30;
/** [요일 0=월][30분 칸 0~47] */
export type Week = boolean[][];

export const emptyWeek = (): Week => WEEKDAYS.map(() => Array.from({ length: SLOTS }, () => false));
/** 칸 번호 → "HH:MM" (48은 "24:00") */
export const slotTime = (i: number) => `${String(Math.floor((i * SLOT_MIN) / 60)).padStart(2, "0")}:${String((i * SLOT_MIN) % 60).padStart(2, "0")}`;
/** "HH:MM" → 칸 번호 (내림·올림) */
export const toSlot = (hm: string, up = false) => {
  const m = Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
  return up ? Math.ceil(m / SLOT_MIN) : Math.floor(m / SLOT_MIN);
};

/** 하루 48칸 → 연속 구간 [시작 칸, 끝 칸) */
export function runsOf(day: boolean[]): [number, number][] {
  const out: [number, number][] = [];
  for (let h = 0; h < SLOTS; h++) {
    if (!day[h]) continue;
    const s = h;
    while (h < SLOTS && day[h]) h++;
    out.push([s, h]);
  }
  return out;
}

/** 시간표 → 요일 패턴. 날짜로 펼치는 일은 서버가 재계획 때마다 하므로 시험일이 바뀌어도 다시 저장할 필요 없음 (#263) */
export const weeklyFromWeek = (week: Week): WeeklySlot[] =>
  WEEKDAYS.flatMap((weekday, d) => runsOf(week[d]!).map(([a, b]) => ({ weekday, start: slotTime(a), end: slotTime(b) })));

/**
 * 칸 하나를 v로 바꾼 새 시간표. 바뀔 것이 없으면 null (#277 키보드·포인터 공통)
 * inClass: 그 칸이 수업과 겹치는가 — 수업 칸(#209)은 고정 일정이라 새로 칠하지 않음 (예전에 칠한 칸을 지우는 것은 됨)
 */
export function withCell(week: Week, d: number, h: number, v: boolean, inClass: boolean): Week | null {
  if (week[d]![h] === v || (v && inClass)) return null;
  return week.map((day, i) => (i === d ? day.map((x, j) => (j === h ? v : x)) : day));
}

/** 저장된 요일 패턴 → 시간표. 비어 있으면 null */
export function weekFromWeekly(weekly: readonly WeeklySlot[]): Week | null {
  if (weekly.length === 0) return null;
  const week = emptyWeek();
  for (const w of weekly) week[WEEKDAYS.indexOf(w.weekday)]!.fill(true, toSlot(w.start), toSlot(w.end, true));
  return week;
}
