import type { Course } from "@swan/contracts";
import { subtractBusyWindows, type TimeWindow } from "./availability-intervals";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const KST_OFFSET = 9 * 60 * MINUTE;

/** 가용 시간 구간 (Google Calendar 빈 시간 등에서 계산). ISO 8601 */
export interface AvailabilityWindow {
  start: string;
  end: string;
}

export interface WeeklyAvailability {
  /** 한국 시각 요일 (일요일 0, 토요일 6). */
  weekday: number;
  /** 자정부터 경과한 분. 종료가 시작보다 작으면 다음 날 종료, 1440은 그날 끝. */
  startMinute: number;
  endMinute: number;
}

export interface AvailabilityChanges {
  weeklyWindows?: WeeklyAvailability[];
  /** 해당 날짜에만 사용자가 직접 입력한 불가 구간. */
  manualUnavailable?: AvailabilityWindow[];
  /** 고정 일정, 실행 중 배정, 조회된 외부 캘린더의 busy 구간. */
  busy?: AvailabilityWindow[];
}

const toTimeWindow = (w: AvailabilityWindow): TimeWindow => ({ start: Date.parse(w.start), end: Date.parse(w.end) });

function weeklyOccurrences(rules: WeeklyAvailability[], now: number, courses: Course[]): TimeWindow[] {
  if (rules.length === 0 || courses.length === 0) return [];
  const lastExamDate = courses.reduce((last, c) => c.exam_date > last ? c.exam_date : last, "");
  const until = Date.parse(`${lastExamDate}T00:00:00+09:00`) + DAY;
  // 전날 시작해 오늘 새벽까지 이어지는 구간도 현재 가용시간에 포함될 수 있다.
  const yesterday = Math.floor((now + KST_OFFSET) / DAY) * DAY - KST_OFFSET - DAY;
  const weekday = new Date(yesterday + KST_OFFSET).getUTCDay();
  const occurrences: TimeWindow[] = [];
  for (const { weekday: day, startMinute, endMinute } of rules) {
    if (!Number.isInteger(day) || day < 0 || day > 6 ||
        !Number.isInteger(startMinute) || startMinute < 0 || startMinute >= 1440 ||
        !Number.isInteger(endMinute) || endMinute < 0 || endMinute > 1440 || startMinute === endMinute) {
      throw new RangeError("주간 가용시간의 요일과 시작·종료 분을 확인하세요");
    }
    const daysUntil = (day - weekday + 7) % 7;
    const endOffset = endMinute * MINUTE + (endMinute < startMinute ? DAY : 0);
    for (let midnight = yesterday + daysUntil * DAY; midnight < until; midnight += 7 * DAY) {
      occurrences.push({ start: midnight + startMinute * MINUTE, end: midnight + endOffset });
    }
  }
  return occurrences;
}

/**
 * 화면에 보여 줄 공부 가능 구간: 날짜 구간과 주간 반복 구간을 펼친 결과를 합친다 (busy는 빼지 않음).
 * 배정에 쓰는 effectiveAvailability와 같은 펼치기 규칙이라, 백엔드가 요일 패턴을 따로 펼치지 않아도 된다 (설계 정리 D1).
 * 겹치거나 맞닿은 구간은 하나로 합친다.
 */
export function listAvailableWindows(
  input: Pick<AvailabilityChanges, "weeklyWindows"> & { windows: AvailabilityWindow[]; courses: Course[] },
  now: string,
): AvailabilityWindow[] {
  const all = [...input.windows.map(toTimeWindow), ...weeklyOccurrences(input.weeklyWindows ?? [], Date.parse(now), input.courses)]
    .filter((w) => w.start < w.end)
    .sort((a, b) => a.start - b.start);
  const merged: TimeWindow[] = [];
  for (const w of all) {
    const last = merged[merged.length - 1];
    if (last && w.start <= last.end) last.end = Math.max(last.end, w.end);
    else merged.push({ ...w });
  }
  return merged.map((w) => ({ start: new Date(w.start).toISOString(), end: new Date(w.end).toISOString() }));
}

export function effectiveAvailability(
  input: AvailabilityChanges & { windows: AvailabilityWindow[]; courses: Course[] },
  now: number,
): TimeWindow[] {
  const available = [
    ...input.windows.map(toTimeWindow),
    ...weeklyOccurrences(input.weeklyWindows ?? [], now, input.courses),
  ].map((w) => ({ start: Math.max(w.start, now), end: w.end }));
  const busy = [...(input.manualUnavailable ?? []), ...(input.busy ?? [])].map(toTimeWindow);
  return subtractBusyWindows(available, busy);
}
