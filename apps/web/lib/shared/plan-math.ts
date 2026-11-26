/**
 * 재계획 입력을 만드는 순수 계산 (DB·LLM 없음)
 *
 * - 잔여 예상시간 (F08 산식 미정 → 선형 비례 가정)
 * - 실제 학습 완료가 확인된 단원 (선행학습 판단용)
 */
import type { Task } from "@swan/contracts";

/**
 * 잔여 예상시간(분).
 * 구현 가정: 잔여 예상시간은 초기 예상시간에 선형 비례 (F08 산식 미정, §10.1 예: 60분 × 30% = 18분).
 * 잔여가 조금이라도 있으면 최소 1분, 잔여 0(완료)이면 0.
 * TODO(백엔드 파트): 실제 학습시간을 반영한 보정식(F08)으로 교체. 산식은 스케줄러 파트와 합의 후
 *   packages/scheduler로 옮기는 것을 권장
 */
export function remainingEstimate(estimatedMinutes: number, remainingPercent: number): number {
  if (remainingPercent <= 0) return 0;
  return Math.max(1, Math.ceil((estimatedMinutes * remainingPercent) / 100));
}

/** 실제 학습 완료가 확인된 단원 = 잔여율 0인 LEARN 블록의 UNIT 범위 */
export function completedUnitIds(tasks: Task[]): string[] {
  const ids = new Set<string>();
  for (const t of tasks) {
    if (t.activity !== "LEARN" || t.remaining_percent !== 0) continue;
    for (const item of t.items) if (item.scope_ref.kind === "UNIT") ids.add(item.scope_ref.id);
  }
  return [...ids];
}
