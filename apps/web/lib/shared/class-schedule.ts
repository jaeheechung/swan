/**
 * 매주 반복되는 수업 시간(#209) → 실제 날짜 구간. 순수 계산 (DB·LLM 없음)
 *
 * 구현 가정: 한국 시간 고정 +09:00 (weekly-availability.ts·스케줄러와 같은 규칙). 요일 0=일요일.
 * 날짜별로 지운 수업(#212 고정 일정 지우기)은 excluded(slot_id|YYYY-MM-DD)로 빼고 펼침.
 * 시험이 끝난 과목의 수업(#231)은 그 과목 시험일(당일 포함)부터 펼치지 않음 — 수업 이름으로 SWAN 과목과 이어 붙임(classEndDates).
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

// ───────────────────── 수업 ↔ SWAN 과목 (#231) ─────────────────────

export interface CourseLike {
  name: string;
  exam_date: string;
}

/**
 * 이름 비교용 키: 유니코드 정규화·소문자, "특강:"·"[특강]" 같은 머리말, 괄호 속 덧말("(영어강의)"), 분반 표기("01분반"·"-02"), 공백·문장부호를 뺌.
 * 구현 가정: 에브리타임 수업 이름과 학생이 적은 과목 이름은 표기만 조금 다르다 (예: "특강: 인지신경과학" ↔ "인지신경과학")
 * #246 리뷰: 머리말은 괄호로 감쌌거나 뒤에 구분자(: -)가 있을 때만 뗌("세미나실습"은 그대로). 괄호 속이 단계 번호("(1)"·"(II)")면 번호는 남김
 *   — "일반물리학(1)"과 "일반물리학(2)"가 같은 키가 되지 않게.
 */
export function courseNameKey(name: string): string {
  return name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/^\s*(?:[[(]\s*(?:특강|세미나|special\s+topics?)\s*[\])]\s*[:：-]?|(?:특강|세미나|special\s+topics?)\s*[:：-])\s*/i, "")
    .replace(/[([{]\s*([0-9]+|[ivx]+)\s*[)\]}]/gi, "$1")
    .replace(/[([{][^)\]}]*[)\]}]/g, "")
    .replace(/\s*-?\s*\d{1,3}\s*분반\s*$|\s*-\s*\d{1,3}\s*$/, "")
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

/**
 * 수업 이름 → 같은 과목으로 보이는 SWAN 과목. 키가 같거나, 짧은 키가 긴 키의 **앞부분**이고 길이가 절반 이상이면 같은 과목
 * (예: "금융공학개론" ↔ "금융공학"). 여러 과목이 맞으면 키가 가장 많이 겹치는(긴) 과목.
 * 구현 가정(#246 리뷰): 가운데·뒤쪽 포함은 잇지 않음 — "경제학" ↔ "국제경제학", "OS" ↔ "Philosophy" 같은 오연결 방지.
 *   키가 2글자 미만이면 앞부분 비교도 하지 않음.
 */
export function matchCourse<C extends CourseLike>(className: string, courses: readonly C[]): C | null {
  const key = courseNameKey(className);
  if (!key) return null;
  let best: { course: C; score: number } | null = null;
  for (const course of courses) {
    const k = courseNameKey(course.name);
    if (!k) continue;
    const [short, long] = k.length <= key.length ? [k, key] : [key, k];
    const prefix = short.length >= 2 && short.length * 2 >= long.length && long.startsWith(short);
    const score = k === key ? Number.MAX_SAFE_INTEGER : prefix ? short.length : 0;
    if (score > 0 && (!best || score > best.score)) best = { course, score };
  }
  return best?.course ?? null;
}

/**
 * 수업(slot_id)별로 더는 펼치지 않을 첫 날짜 = 이어 붙인 과목의 시험일 (#231). 과목과 이어지지 않은 수업(예: 중급영작문)은 없음 → 끝까지 펼침.
 * 구현 가정: 시험이 끝나면 그 과목 수업도 종강한 것으로 봄 (과목당 시험일은 하나)
 */
export function classEndDates(classes: readonly WeeklyClass[], courses: readonly CourseLike[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const c of classes) {
    const course = matchCourse(c.name, courses);
    if (course) out.set(c.slot_id, course.exam_date);
  }
  return out;
}

/**
 * 첫 날짜 ~ 마지막 날짜(둘 다 포함, 한국 날짜)의 수업을 시각 순으로 펼침.
 * endDates(slot_id → 시험일)가 있으면 그 날짜(당일 포함)부터는 그 수업을 펼치지 않음 (#231).
 * 구현 가정: 최대 400일까지만 펼침 (잘못된 범위로 끝없이 돌지 않게)
 */
export function expandClasses(
  classes: WeeklyClass[],
  fromDate: string,
  toDate: string,
  excluded: ReadonlySet<string> = new Set(),
  endDates: ReadonlyMap<string, string> = new Map(),
): ClassOccurrence[] {
  const out: ClassOccurrence[] = [];
  if (classes.length === 0 || fromDate > toDate) return out;
  for (let d = fromDate, i = 0; d <= toDate && i < 400; d = addDays(d, 1), i++) {
    const wd = weekdayOfDate(d);
    for (const c of classes) {
      if (c.weekday !== wd || excluded.has(exclusionKey(c.slot_id, d))) continue;
      const end = endDates.get(c.slot_id);
      if (end && d >= end) continue;
      out.push({ slot_id: c.slot_id, name: c.name, place: c.place, date: d, start: kstMinuteToIso(d, c.start_minute), end: kstMinuteToIso(d, c.end_minute) });
    }
  }
  return out.sort((a, b) => a.start.localeCompare(b.start) || a.slot_id.localeCompare(b.slot_id));
}

/**
 * 재계획에 넘길 수업 구간: 어제(한국 날짜) ~ 마지막 시험일. 과목이 없으면 오늘부터 2주.
 * 지난 시간은 스케줄러가 now로 자르므로 어제부터 펼쳐도 됨 (자정 직후 진행 중인 수업 포함).
 * 시험이 끝난 과목의 수업(시험일 당일 포함)은 바쁜 시간이 아님 (#231) — 그 시간에 다른 과목 공부를 놓을 수 있게.
 */
export function classBusyForPlanning(classes: WeeklyClass[], nowIso: string, courses: readonly CourseLike[], excluded?: ReadonlySet<string>): ClassOccurrence[] {
  const today = kstDate(nowIso);
  const examDates = courses.map((c) => c.exam_date);
  const last = examDates.length ? [...examDates].sort().at(-1)! : addDays(today, 14);
  return expandClasses(classes, addDays(today, -1), last < today ? today : last, excluded, classEndDates(classes, courses));
}
