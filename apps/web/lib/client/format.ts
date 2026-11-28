/**
 * 표시용 형식.
 * 구현 가정: 화면의 날짜·시각 표시와 입력은 한국 시간(Asia/Seoul) 기준 (§11 시간대 미정)
 */
import type { Activity } from "@swan/contracts";

export const TIME_ZONE = "Asia/Seoul";
const KST_OFFSET = "+09:00";

export const ACTIVITY_LABEL: Record<Activity, string> = { LEARN: "학습", RECALL: "인출", REVIEW: "복습" };
export const TIER_LABEL = { CORE: "핵심", EXTRA: "추가" } as const;
export const PRIORITY_LABEL = { HIGH: "높음", NORMAL: "보통", LOW: "낮음" } as const;
export const HOLD_REASON_LABEL = { NO_CAPACITY: "시간 부족", PREREQUISITE: "선행 학습 필요" } as const;

// 돌탑 선화 디자인의 과목 돌 색 (docs/design/stone). 짙은 갈색 선 위에서 보이는 파스텔만 씀
// 디자인 시안 2(로고 무드): 살구·회청·오트·세이지·회보라·모래 — 채도를 낮춘 돌 색
export const COURSE_COLORS = ["#f0d2c8", "#d5dbe0", "#e6dcc8", "#d9ddc5", "#ddd5dc", "#ecd9c2"];

/**
 * 과목 구분용 색 (화면 표시 전용, 과목 ID로 고정)
 * 화면에서는 app/course-colors.tsx가 과목 등록 순서대로 겹치지 않게 배정하고, 과목 목록을 아직 못 읽었을 때만 이 해시 값을 씀
 */
export function courseColor(courseId: string): string {
  let h = 0;
  for (const ch of courseId) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return COURSE_COLORS[h % COURSE_COLORS.length]!;
}

const dateFmt =new Intl.DateTimeFormat("ko-KR", { timeZone: TIME_ZONE, month: "long", day: "numeric", weekday: "short" });
const timeFmt = new Intl.DateTimeFormat("ko-KR", { timeZone: TIME_ZONE, hour: "2-digit", minute: "2-digit", hour12: false });
const keyFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" });

/** ISO → KST 날짜 키 YYYY-MM-DD (시험일·달력·기록 시각) */
export const kstDateKey = (iso: string) => keyFmt.format(new Date(iso));
export const formatDate = (iso: string) => dateFmt.format(new Date(iso));
export const formatTime = (iso: string) => timeFmt.format(new Date(iso));

/** 자정 뒤의 시각은 학습일보다 달력 날짜가 하루 늦다. */
export const formatStudyTime = (iso: string, studyKey: string) =>
  kstDateKey(iso) === studyKey ? formatTime(iso) : `다음 날 ${formatTime(iso)}`;

/** 같은 날짜면 "다음 날"은 한 번만 쓴다. */
export const formatStudyRange = (start: string, end: string, studyKey: string) =>
  `${formatStudyTime(start, studyKey)}–${kstDateKey(end) === kstDateKey(start) ? formatTime(end) : formatStudyTime(end, studyKey)}`;

/** KST 날짜(YYYY-MM-DD) + 시각(HH:MM) → ISO (offset 포함) */
export const kstToIso = (date: string, time: string) => `${date}T${time}:00${KST_OFFSET}`;

/** 오늘부터 n일 뒤의 KST 날짜 YYYY-MM-DD */
export const kstDatePlus = (days: number) => keyFmt.format(new Date(Date.now() + days * 86_400_000));

/** 잔여율 표시: 정수면 그대로, 소수면 소수 둘째 자리까지 (내부 정밀도는 4자리) */
export const formatPercent = (n: number) => (Number.isInteger(n) ? `${n}%` : `${n.toFixed(2)}%`);

export function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** 누적 시간 표시: "3초", "12분 5초", "1시간 2분" (타이머의 mm:ss와 헷갈리지 않게) */
export function formatDurationWords(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return `${h}시간 ${m}분`;
  if (m > 0) return s > 0 ? `${m}분 ${s}초` : `${m}분`;
  return `${s}초`;
}

const longDateFmt = new Intl.DateTimeFormat("ko-KR", { timeZone: TIME_ZONE, month: "long", day: "numeric", weekday: "long" });
const shortDayFmt = new Intl.DateTimeFormat("ko-KR", { timeZone: TIME_ZONE, weekday: "short" });

/** "11월 24일 화요일" */
export const formatDateLong = (d: string | Date) => longDateFmt.format(new Date(d));
/** "화" */
export const formatWeekday = (d: string | Date) => shortDayFmt.format(new Date(d)).replace("요일", "");
/** "11.24" (KST 날짜 키에서) */
export const formatDayKey = (key: string) => `${Number(key.slice(5, 7))}.${Number(key.slice(8, 10))}`;

/** KST 날짜 키(YYYY-MM-DD) 사이의 날 수 (b − a) */
export const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

/** 시험 D-day 표시: "D-9", "D-day", 지났으면 "시험 끝" */
export function formatDday(todayKey: string, examDate: string): string {
  const n = daysBetween(todayKey, examDate);
  return n > 0 ? `D-${n}` : n === 0 ? "D-day" : "시험 끝";
}

/** 두 ISO 시각 사이의 분 */
export const minutesBetween = (start: string, end: string) => Math.round((new Date(end).getTime() - new Date(start).getTime()) / 60_000);

/** "1시간 20분" / "50분" */
export function formatMinutes(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return [h ? `${h}시간` : "", m ? `${m}분` : ""].filter(Boolean).join(" ") || "0분";
}

/** 요청 ID. crypto.randomUUID는 https·localhost에서만 있으므로 LAN(http) 테스트용 대체값을 둠 */
export function newRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `req-${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}
