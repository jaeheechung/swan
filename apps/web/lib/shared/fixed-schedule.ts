/**
 * 고정 일정 (#211·#212): SWAN이 배정하지 않는 시간 — 에브리타임 수업(매주 반복, #209) + Google 캘린더 일정(#210).
 * 전체 일정·주차 상세 화면이 SWAN 과업과 같은 축에 그리는 한 가지 형식으로 모읍니다. 순수 계산 (DB·LLM 없음)
 *
 * 구현 가정: 주는 월요일에 시작 (한국 날짜). 학습일 경계(오전 6시, #179)는 화면이 돌을 놓을 때 씀.
 */
import { addDays, type ClassOccurrence, expandClasses, isDateKey, kstDate, type WeeklyClass } from "./class-schedule";

export type FixedKind = "CLASS" | "CALENDAR";

export interface FixedEvent {
  /** 화면·지우기 요청에서 쓰는 키. 수업 class:<slot_id>:<날짜>, 캘린더 cal:<이벤트 키 | busy_id> (이벤트 키는 다시 동기화해도 같음) */
  id: string;
  kind: FixedKind;
  title: string;
  place: string | null;
  start: string;
  end: string;
  /** 시작 시각의 한국 날짜 */
  date: string;
  /** 수업 slot_id / 캘린더 busy_id */
  ref: string;
}

export interface CalendarBusyLike {
  busy_id: string;
  start: string;
  end: string;
  title?: string | null;
  event_key?: string | null;
}

export const classEventId = (slotId: string, date: string) => `class:${slotId}:${date}`;
export const calendarEventId = (key: string) => `cal:${key}`;

/** 지운 캘린더 일정 기록 키: 이벤트 키 + 시작 시각 (시간을 옮긴 일정은 다른 키) */
export const calendarExclusionKey = (eventKey: string, start: string) => `${eventKey}@${new Date(start).toISOString()}`;

/** 고정 일정 키 → 종류·참조·날짜 (잘못된 키는 null) */
export function parseFixedEventId(id: string): { kind: "CLASS"; slot_id: string; date: string } | { kind: "CALENDAR"; key: string } | null {
  const c = id.match(/^class:(.+):(\d{4}-\d{2}-\d{2})$/);
  if (c) return isDateKey(c[2]!) ? { kind: "CLASS", slot_id: c[1]!, date: c[2]! } : null;
  const k = id.match(/^cal:(.+)$/);
  return k ? { kind: "CALENDAR", key: k[1]! } : null;
}

const fromClass = (o: ClassOccurrence): FixedEvent => ({
  id: classEventId(o.slot_id, o.date),
  kind: "CLASS",
  title: o.name,
  place: o.place,
  start: o.start,
  end: o.end,
  date: o.date,
  ref: o.slot_id,
});

/**
 * [from, to] 한국 날짜(둘 다 포함)의 고정 일정을 시각 순으로. 캘린더 일정은 그 기간과 겹치는 것만.
 * excludedClasses: 날짜별로 지운 수업 키(slot_id|날짜, #212)
 */
export function buildFixedEvents(input: {
  classes: WeeklyClass[];
  calendar: CalendarBusyLike[];
  from: string;
  to: string;
  excludedClasses?: ReadonlySet<string>;
}): FixedEvent[] {
  const rangeStart = Date.parse(`${input.from}T00:00:00+09:00`);
  const rangeEnd = Date.parse(`${addDays(input.to, 1)}T00:00:00+09:00`);
  const cal = input.calendar
    .filter((b) => Date.parse(b.start) < rangeEnd && Date.parse(b.end) > rangeStart)
    .map<FixedEvent>((b) => ({
      id: calendarEventId(b.event_key ?? b.busy_id),
      kind: "CALENDAR",
      title: b.title?.trim() || "캘린더 일정",
      place: null,
      start: b.start,
      end: b.end,
      date: kstDate(b.start),
      ref: b.busy_id,
    }));
  const classes = expandClasses(input.classes, input.from, input.to, input.excludedClasses).map(fromClass);
  return [...classes, ...cal].sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id));
}

// ───────────────────────── 주 단위 ─────────────────────────

/** 그 날짜가 속한 주의 월요일 */
export function mondayOf(date: string): string {
  const wd = new Date(`${date}T00:00:00Z`).getUTCDay(); // 0=일
  return addDays(date, wd === 0 ? -6 : 1 - wd);
}

/** 월요일 날짜 → 월~일 7개 */
export const weekDays = (monday: string) => Array.from({ length: 7 }, (_, i) => addDays(monday, i));

/** 구현 가정: 전체 일정은 최대 26주까지 (한 학기) */
export const MAX_WEEKS = 26;

/** 이번 주 ~ (마지막 시험일·마지막 배정 중 늦은 날)이 속한 주. 그런 날이 없으면 이번 주 + 다음 주 */
export function planWeeks(today: string, lastDates: (string | null | undefined)[]): string[] {
  const first = mondayOf(today);
  const lastKey = lastDates.filter((d): d is string => !!d && d >= today).sort().at(-1) ?? addDays(today, 7);
  const last = mondayOf(lastKey);
  const out: string[] = [];
  for (let m = first; m <= last && out.length < MAX_WEEKS; m = addDays(m, 7)) out.push(m);
  return out;
}
