/**
 * 시험 시각 (#146) ↔ 화면의 "HH:MM" 두 칸. 순수 계산, 한국 시각 고정.
 * 저장은 시각(ISO)이지만 화면에서는 시험일 + 시작·종료 시각으로 다룸 — 시험일을 바꾸면 같은 시각이 새 날짜로 옮겨짐.
 */
export interface ExamTimes {
  /** "13:45" 또는 "" */
  start: string;
  end: string;
}
export const NO_TIMES: ExamTimes = { start: "", end: "" };

const hm = (iso: string | null | undefined) => (iso ? new Date(Date.parse(iso) + 9 * 3_600_000).toISOString().slice(11, 16) : "");
export const toExamTimes = (startIso: string | null | undefined, endIso: string | null | undefined): ExamTimes => ({ start: hm(startIso), end: hm(endIso) });

/** 저장할 값. 비운 칸은 null(지우기) */
export const examTimeBody = (date: string, t: ExamTimes): { exam_start_at: string | null; exam_end_at: string | null } => ({
  exam_start_at: t.start ? `${date}T${t.start}:00+09:00` : null,
  exam_end_at: t.end ? `${date}T${t.end}:00+09:00` : null,
});

/** 둘 다 비우거나 둘 다 적어야 하고, 시작이 먼저. 문제가 없으면 null */
export function examTimeProblem(t: ExamTimes): string | null {
  if (!t.start && !t.end) return null;
  if (!t.start || !t.end) return "시험 시작과 끝 시각을 둘 다 적거나 둘 다 비워 주세요";
  return t.start < t.end ? null : "시험이 끝나는 시각은 시작보다 늦어야 해요";
}

/** "13:45–15:15" (종료만 있으면 "15:15까지", 없으면 "") */
export const formatExamTimes = (t: ExamTimes | undefined): string => (!t?.end ? "" : t.start ? `${t.start}–${t.end}` : `${t.end}까지`);
