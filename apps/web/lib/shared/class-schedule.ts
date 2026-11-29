/**
 * 매주 반복되는 수업 시간(#209) → 실제 날짜 구간. 순수 계산 (DB·LLM 없음)
 *
 * 구현 가정: 한국 시간 고정 +09:00 (weekly-availability.ts·스케줄러와 같은 규칙). 요일 0=일요일.
 * 날짜별로 지운 수업(#212 고정 일정 지우기)은 excluded(slot_id|YYYY-MM-DD)로 빼고 펼침.
 */

export interface WeeklyClass {
  slot_id: string;
  name: string;
  place: string | null;
  weekday: number;
  start_minute: number;
  end_minute: number;
}

export interface ClassOccurrence {
  slot_id: string;
  name: string;
  place: string | null;
  /** 한국 날짜 YYYY-MM-DD */
  date: string;
  start: string;
  end: string;
}

const KST_MS = 9 * 3_600_000;
const DAY_MS = 86_400_000;

/** ISO 시각 → 한국 날짜 YYYY-MM-DD */
export const kstDate = (iso: string | number) => new Date((typeof iso === "number" ? iso : Date.parse(iso)) + KST_MS).toISOString().slice(0, 10);
/** 한국 날짜 + 자정부터 분 → ISO (UTC) */
export const kstMinuteToIso = (date: string, minute: number) => new Date(Date.parse(`${date}T00:00:00Z`) - KST_MS + minute * 60_000).toISOString();
export const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
/** 0=일요일 */
export const weekdayOfDate = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();
/** 실제로 있는 날짜 YYYY-MM-DD인가 (2026-02-30·2026-13-01은 거짓) */
export const isDateKey = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
export const exclusionKey = (slotId: string, date: string) => `${slotId}|${date}`;

/**
 * 첫 날짜 ~ 마지막 날짜(둘 다 포함, 한국 날짜)의 수업을 시각 순으로 펼침.
 * 구현 가정: 최대 400일까지만 펼침 (잘못된 범위로 끝없이 돌지 않게)
 */
export function expandClasses(classes: WeeklyClass[], fromDate: string, toDate: string, excluded: ReadonlySet<string> = new Set()): ClassOccurrence[] {
  const out: ClassOccurrence[] = [];
  if (classes.length === 0 || fromDate > toDate) return out;
  for (let d = fromDate, i = 0; d <= toDate && i < 400; d = addDays(d, 1), i++) {
    const wd = weekdayOfDate(d);
    for (const c of classes) {
      if (c.weekday !== wd || excluded.has(exclusionKey(c.slot_id, d))) continue;
      out.push({ slot_id: c.slot_id, name: c.name, place: c.place, date: d, start: kstMinuteToIso(d, c.start_minute), end: kstMinuteToIso(d, c.end_minute) });
    }
  }
  return out.sort((a, b) => a.start.localeCompare(b.start) || a.slot_id.localeCompare(b.slot_id));
}

/**
 * 재계획에 넘길 수업 구간: 어제(한국 날짜) ~ 마지막 시험일. 과목이 없으면 오늘부터 2주.
 * 지난 시간은 스케줄러가 now로 자르므로 어제부터 펼쳐도 됨 (자정 직후 진행 중인 수업 포함).
 */
export function classBusyForPlanning(classes: WeeklyClass[], nowIso: string, examDates: string[], excluded?: ReadonlySet<string>): ClassOccurrence[] {
  const today = kstDate(nowIso);
  const last = examDates.length ? [...examDates].sort().at(-1)! : addDays(today, 14);
  return expandClasses(classes, addDays(today, -1), last < today ? today : last, excluded);
}
