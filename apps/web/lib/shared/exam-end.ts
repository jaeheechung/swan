/**
 * 시험 종료 시각(#146·#224)을 새 시험일로 옮김: 같은 한국 시각, 날짜만 바꿈. 순수 계산.
 * 종료 시각이 없으면 undefined (보내지 않음 → #224 전 서버의 엄격한 PATCH 본문과도 호환)
 * 예: "2026-12-14T06:15:00.000Z"(12/14 15:15 KST) + "2026-12-16" → "2026-12-16T15:15:00+09:00"
 */
export function shiftedExamEnd(endIso: string | undefined, examDate: string): string | undefined {
  if (!endIso) return undefined;
  const kst = new Date(Date.parse(endIso) + 9 * 3_600_000).toISOString();
  return `${examDate}T${kst.slice(11, 19)}+09:00`;
}
