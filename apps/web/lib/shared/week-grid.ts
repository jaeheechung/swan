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

/** 두 시간표가 칸마다 같은가 */
export const sameWeek = (a: Week, b: Week) =>
  a.length === b.length && a.every((day, d) => day.length === b[d]?.length && day.every((on, h) => on === b[d]![h]));

/**
 * 1단계를 떠날 때(다음 버튼·단계 탭) 시간표를 저장해야 하는가 (#272)
 * - saved: 서버에 저장된 요일 패턴을 시간표로 바꾼 것. null = 저장된 요일 패턴이 없음(기본값·예전 날짜 구간만 보이는 중) 또는 불러오기 실패
 * - undefined = 아직 불러오는 중 — 불러오면 화면 시간표가 서버 값으로 바뀌므로 저장하지 않음
 * 구현 가정: 저장된 패턴과 칸마다 같으면 다시 보내지 않음 (PUT은 재계획을 부르므로)
 */
export function weekNeedsSave(week: Week, saved: Week | null | undefined): boolean {
  if (saved === undefined) return false;
  return saved === null || !sameWeek(week, saved);
}

/** 저장된 요일 패턴 → 시간표. 비어 있으면 null */
export function weekFromWeekly(weekly: readonly WeeklySlot[]): Week | null {
  if (weekly.length === 0) return null;
  const week = emptyWeek();
  for (const w of weekly) week[WEEKDAYS.indexOf(w.weekday)]!.fill(true, toSlot(w.start), toSlot(w.end, true));
  return week;
}
