/**
 * 수행률 → 블록 잔여율 갱신 (U4, 명세 §4.4·§4.5·§8.7) — 확정 규칙
 *
 *   갱신 후 잔여율 = 갱신 전 잔여율 × (1 − 이번 수행률 / 100)
 *
 * - 이번 수행률은 "현재 잔여분" 기준, 0~100 정수(1%p 단위)
 * - 100 → 70% 수행 → 30 → 50% 수행 → 15 → 100% 수행 → 0(완료)
 * - 0% 응답은 잔여 유지 (완료 아님)
 * - 메모는 잔여율을 바꾸지 않음
 *
 * 구현 가정(§11 미정 사항): 내부 저장 정밀도는 소수 4자리.
 * 반올림만으로 양수 잔여가 0이 되어 완료되는 일은 없도록 한다.
 */
import type { Task } from "./schemas";

export const PRECISION_DECIMALS = 4; // 구현 가정
const MIN_POSITIVE = 1 / 10 ** PRECISION_DECIMALS;

export class InvalidProgressError extends Error {}

export function applyProgress(remainingBefore: number, progressPercent: number): number {
  if (!Number.isInteger(progressPercent) || progressPercent < 0 || progressPercent > 100) {
    throw new InvalidProgressError("수행률은 0~100 사이 정수(1%p 단위)여야 합니다");
  }
  if (remainingBefore < 0 || remainingBefore > 100) {
    throw new InvalidProgressError("잔여율은 0~100 이어야 합니다");
  }
  if (progressPercent === 100) return 0;
  const raw = remainingBefore * (1 - progressPercent / 100);
  const factor = 10 ** PRECISION_DECIMALS;
  const rounded = Math.round(raw * factor) / factor;
  // 실제로 남은 양이 있으면 반올림으로 0을 만들지 않는다
  if (raw > 0 && rounded === 0) return MIN_POSITIVE;
  return rounded;
}

export function isCompleted(task: Pick<Task, "remaining_percent">): boolean {
  return task.remaining_percent === 0;
}

/** 조회용 전체 누적 완료율 = 100 − 블록 잔여율 */
export function cumulativeCompletion(task: Pick<Task, "remaining_percent">): number {
  return 100 - task.remaining_percent;
}

export interface ProgressReport {
  task_id: string;
  progress_percent: number;
  /** 선택. 비어 있으면 기존 메모를 유지(자동 삭제 금지) */
  note?: string | null;
}

/** 블록에 수행 결과를 적용. task_id·메모는 유지되고 잔여율만 바뀐다. */
export function recordProgress<T extends Pick<Task, "task_id" | "remaining_percent" | "resume_note">>(
  task: T,
  report: ProgressReport,
): T {
  if (report.task_id !== task.task_id) {
    throw new InvalidProgressError("다른 블록에 수행률을 적용할 수 없습니다");
  }
  const note = report.note?.trim() ? report.note.trim() : task.resume_note;
  return {
    ...task,
    remaining_percent: applyProgress(task.remaining_percent, report.progress_percent),
    resume_note: note,
  };
}
