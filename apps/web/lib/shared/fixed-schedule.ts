/**
 * 고정 일정 (#211·#212): SWAN이 배정하지 않는 시간 — 에브리타임 수업(매주 반복, #209) + Google 캘린더 일정(#210).
 * 전체 일정·주차 상세 화면이 SWAN 과업과 같은 축에 그리는 한 가지 형식으로 모읍니다. 순수 계산 (DB·LLM 없음)
 *
 * 구현 가정: 주는 월요일에 시작 (한국 날짜). 조회 범위와 화면 배치 모두 학습일 경계(오전 6시, #179)를 씀.
 */
import { addDays, type ClassOccurrence, classEndDates, type CourseLike, expandClasses, isDateKey, kstDate, type WeeklyClass } from "./class-schedule";

export type FixedKind = "CLASS" | "CALENDAR";

export interface FixedEvent {
  /** 화면·지우기 요청에서 쓰는 키. 수업 class:<slot_id>:<날짜>, 캘린더 cal:<이벤트 키 | busy_id> (이벤트 키는 다시 동기화해도 같음) */
  id: string;
  kind: FixedKind;
  title: string;
  place: string | null;
  start: string;
  end: string;
  /** 시작 시각의 한국 달력 날짜 (수업 지우기 키에 씀). 화면 배치는 학습일 겹침으로 정하므로 범위 시작보다 앞설 수 있음 */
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

/** 학습일 범위 [from 06:00, to 다음 날 06:00) (한국 시간, #179) — 화면이 학습일로 나누는 기준과 같게 */
export function studyDayRange(from: string, to: string): [number, number] {
  return [Date.parse(`${from}T06:00:00+09:00`), Date.parse(`${addDays(to, 1)}T06:00:00+09:00`)];
}

/**
 * [from, to] 학습일(둘 다 포함, 오전 6시 경계)과 겹치는 고정 일정을 시각 순으로.
 * 여러 학습일에 걸친 일정은 그대로 한 번만 넣고, 화면이 날마다 잘라 그림.
 * excludedClasses: 날짜별로 지운 수업 키(slot_id|날짜, #212)
 * courses: SWAN 과목 — 이름이 이어지는 수업은 그 과목 시험일(당일 포함)부터 넣지 않음 (#231)
 */
export function buildFixedEvents(input: {
  classes: WeeklyClass[];
  calendar: CalendarBusyLike[];
  from: string;
  to: string;
  excludedClasses?: ReadonlySet<string>;
  courses?: readonly CourseLike[];
}): FixedEvent[] {
  const [rangeStart, rangeEnd] = studyDayRange(input.from, input.to);
  const overlaps = (start: string, end: string) => Date.parse(start) < rangeEnd && Date.parse(end) > rangeStart;
  const cal = input.calendar
    .filter((b) => overlaps(b.start, b.end))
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
  // 수업은 달력 날짜로 펼치므로 마지막 학습일의 새벽(다음 날 0~6시)까지 하루 더 펼친 뒤 범위로 거름
  const classes = expandClasses(input.classes, input.from, addDays(input.to, 1), input.excludedClasses, classEndDates(input.classes, input.courses ?? []))
    .filter((o) => overlaps(o.start, o.end))
    .map(fromClass);
  return [...classes, ...cal].sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id));
}

/** 학습일 창: 그날 06:00 ~ 다음 날 06:00 (#179), 그날 0시(한국)부터 분 */
const DAY_START = 6 * 60;
const DAY_END = 30 * 60;

/**
 * 일정이 그 학습일 창과 겹치는 부분을 그날 0시(한국)부터 분으로. 겹치지 않으면 null.
 * 여러 학습일에 걸친 일정(예: 금 18:00~토 12:00)은 화면이 겹치는 날마다 잘라서 그림 — 축·다음 주 줄 밖으로 넘치지 않게.
 */
export function segmentOn(start: string, end: string, day: string): [number, number] | null {
  const base = Date.parse(`${day}T00:00:00+09:00`);
  const a = Math.max(DAY_START, (Date.parse(start) - base) / 60_000);
  const b = Math.min(DAY_END, (Date.parse(end) - base) / 60_000);
  return b > a ? [a, b] : null;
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
