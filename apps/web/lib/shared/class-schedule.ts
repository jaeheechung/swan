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

/** "특강:"·"[특강]"·"Special Topics:" 머리말 (정규화·소문자 뒤에 적용) */
const SPECIAL_TOPIC_PREFIX = /^\s*(?:[[(]\s*(?:특강|special\s+topics?)\s*[\])]\s*[:-]?|(?:특강|special\s+topics?)\s*[:-])\s*/;

/** 머리말은 남긴 이름 키: "특강: 인공지능"과 "인공지능"을 구별할 때 씀 */
function fullNameKey(name: string): string {
  return name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[([{]\s*(?:영어\s*강의|영강|원어\s*강의|\d{1,3}\s*분반)\s*[)\]}]/g, " ")
    .replace(/(?:\s+|\s*-\s*)\d{1,3}\s*분반\s*$|(?<=\p{Script=Hangul}.*|\p{L}{5}.*)\s*-\s*0\d{1,2}\s*$/u, "")
    .replace(/[^\p{L}\p{M}\p{N}\p{S}#]+/gu, "");
}

/**
 * 이름 비교용 키: 유니코드 정규화·소문자, "특강:"·"[특강]" 머리말, 강의 방식만 알리는 괄호("(영어강의)"), 분반 표기(" 01분반"·"-02"), 공백·문장부호를 뺌.
 * 구현 가정: 다른 과목을 가르는 표기는 남김 — 괄호 속 단계·구분("(1)"·"(실험)"), 기호("C++"·"C#"), "-1"(분반 "-01"과 달리 단계일 수 있음),
 *   짧은 영문 뒤의 "-001"("CS-001" 같은 과목 번호), 구분자 없는 머리말 단어("세미나실습")와 "세미나:"(같은 이름의 강의와 따로 듣는 수업일 수 있음).
 */
export function courseNameKey(name: string): string {
  return fullNameKey(name.normalize("NFKC").toLowerCase().replace(SPECIAL_TOPIC_PREFIX, ""));
}

/** 구현 가정: 이름 끝에 붙어도 같은 과목으로 보는 말. "실험"·"실습"·"연습"·"회화"·단계 번호처럼 다른 수업을 뜻할 수 있는 말은 넣지 않음 */
const HARMLESS_SUFFIXES = ["개론", "원론"];

/** 두 키가 한쪽 끝의 HARMLESS_SUFFIXES 하나만 다른가 (한 글자 이름에는 쓰지 않음) */
const differsByHarmlessSuffix = (a: string, b: string) =>
  Math.min(a.length, b.length) >= 2 && HARMLESS_SUFFIXES.some((s) => a === b + s || b === a + s);

/**
 * 수업 이름 → 같은 과목으로 보이는 SWAN 과목. 머리말까지 같은 과목 → 키가 같은 과목 → 끝의 "개론"·"원론"만 다른 과목 (예: "금융공학개론" ↔ "금융공학").
 * 구현 가정(#246 리뷰): 확실하지 않으면 잇지 않음 — 못 이으면 수업이 일정에 남을 뿐이지만, 잘못 이으면 실제 수업 시간이 빈 시간이 되고 학생이 끊을 수 없음.
 *   그래서 앞부분·포함 비교는 하지 않고("일반화학실험" ↔ "일반화학"), 맞는 과목이 여럿인데 시험일이 다르면 잇지 않음.
 */
export function matchCourse<C extends CourseLike>(className: string, courses: readonly C[]): C | null {
  const key = courseNameKey(className);
  if (!key) return null;
  const steps: ((name: string) => boolean)[] = [
    (name) => fullNameKey(name) === fullNameKey(className),
    (name) => courseNameKey(name) === key,
    (name) => differsByHarmlessSuffix(key, courseNameKey(name)),
  ];
  const found = steps.map((same) => courses.filter((c) => same(c.name))).find((list) => list.length > 0) ?? [];
  const [first] = found;
  return first && found.every((c) => c.exam_date === first.exam_date) ? first : null;
}

/**
 * 수업(slot_id)별로 더는 펼치지 않을 첫 날짜 = 이어 붙인 과목의 시험일 (#231). 과목과 이어지지 않은 수업(예: 중급영작문)은 없음 → 끝까지 펼침.
 * 구현 가정: 시험이 끝나면 그 과목 수업도 종강한 것으로 봄 (과목당 시험일은 하나).
 *   시간표에 과목과 머리말까지 이름이 같은 수업이 따로 있으면, 머리말이나 "개론"·"원론"이 다른 수업은 다른 과목으로 봄
 *   ("인공지능"과 "특강: 인공지능", "금융공학"과 "금융공학개론"을 함께 듣는 경우)
 */
export function classEndDates(classes: readonly WeeklyClass[], courses: readonly CourseLike[]): Map<string, string> {
  const classKeys = new Set(classes.map((c) => fullNameKey(c.name)));
  const out = new Map<string, string>();
  for (const c of classes) {
    const course = matchCourse(c.name, courses);
    if (!course) continue;
    const courseKey = fullNameKey(course.name);
    if (courseKey === fullNameKey(c.name) || !classKeys.has(courseKey)) out.set(c.slot_id, course.exam_date);
  }
  return out;
}

/**
 * 과목이 before → after로 바뀔 때(등록·수정·삭제) 어느 수업이든 펼치는 마지막 날이 달라지는가 (#264).
 * 수업은 모든 과목의 공용 가용시간에서 빠지므로, 달라지면 바뀐 과목에 블록이 없어도 다른 과목 배정을 다시 계산해야 함
 */
export function classEndsChanged(classes: readonly WeeklyClass[], before: readonly CourseLike[], after: readonly CourseLike[]): boolean {
  const a = classEndDates(classes, before);
  const b = classEndDates(classes, after);
  return classes.some((c) => a.get(c.slot_id) !== b.get(c.slot_id));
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
