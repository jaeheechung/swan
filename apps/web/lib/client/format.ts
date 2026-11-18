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

const COURSE_COLORS = ["#3d5afe", "#e8590c", "#0ca678", "#ae3ec9", "#1c7ed6", "#f08c00", "#d6336c", "#2f9e44"];

/** 과목 구분용 색 (화면 표시 전용, 과목 ID로 고정) */
export function courseColor(courseId: string): string {
  let h = 0;
  for (const ch of courseId) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return COURSE_COLORS[h % COURSE_COLORS.length]!;
}

const dateFmt =new Intl.DateTimeFormat("ko-KR", { timeZone: TIME_ZONE, month: "long", day: "numeric", weekday: "short" });
const timeFmt = new Intl.DateTimeFormat("ko-KR", { timeZone: TIME_ZONE, hour: "2-digit", minute: "2-digit", hour12: false });
const keyFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" });

/** ISO → KST 날짜 키 YYYY-MM-DD (날짜별 묶기용) */
export const kstDateKey = (iso: string) => keyFmt.format(new Date(iso));
export const formatDate = (iso: string) => dateFmt.format(new Date(iso));
export const formatTime = (iso: string) => timeFmt.format(new Date(iso));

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
