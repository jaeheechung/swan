/**
 * 재계획 입력을 만드는 순수 계산 (DB·LLM 없음)
 *
 * - 잔여 예상시간 (F08 산식 미정 → 선형 비례 가정)
 * - 실제 학습 완료가 확인된 단원 (선행학습 판단) · Task별 실제 완료 시각 (복습 간격, #96)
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

/**
 * 단원마다 "그 단원의 학습"으로 보는 LEARN 블록 (completedUnitIds, #96 인계 메모).
 *
 * - 한 단원의 첫 학습이 여러 블록으로 나뉠 수 있음(A1·A2, 서로 다른 series의 1회차) → 그 단원의 UNIT 범위를 가진
 *   LEARN 중 가장 낮은 회차(round_no)를 모두 봄. 2회독 이상은 다시 읽기라 선행학습 완료 판단에서 뺌.
 * - 구현 가정(#96): F09 추가 요청으로 만든 LEARN(supplementalTaskIds)은 보강이라 뺌 — 첫 학습을 끝낸 단원이 보강
 *   학습 때문에 다시 미완료가 되지 않게. 그 단원을 덮는 LEARN이 추가 요청 것뿐이면 그것들을 씀.
 */
function learnBasisByUnit(tasks: Task[], supplementalTaskIds: ReadonlySet<string>): Map<string, Task[]> {
  const all = new Map<string, Task[]>();
  for (const t of tasks) {
    if (t.activity !== "LEARN") continue;
    for (const item of t.items) {
      if (item.scope_ref.kind !== "UNIT") continue;
      const list = all.get(item.scope_ref.id) ?? [];
      if (!list.includes(t)) list.push(t);
      all.set(item.scope_ref.id, list);
    }
  }
  const out = new Map<string, Task[]>();
  for (const [unitId, list] of all) {
    const base = list.filter((t) => !supplementalTaskIds.has(t.task_id));
    const pool = base.length > 0 ? base : list;
    const firstRound = Math.min(...pool.map((t) => t.round_no));
    out.set(unitId, pool.filter((t) => t.round_no === firstRound));
  }
  return out;
}

/**
 * 실제 학습 완료가 확인된 단원 = 그 단원의 학습 블록(learnBasisByUnit)이 모두 잔여율 0.
 * A1 100%·A2 70%처럼 첫 학습의 한 조각만 끝냈으면 미완료 (#96 인계 메모). 0% 응답·부분 수행·복습은 완료가 아님.
 */
export function completedUnitIds(tasks: Task[], supplementalTaskIds: ReadonlySet<string> = new Set()): string[] {
  const ids: string[] = [];
  for (const [unitId, basis] of learnBasisByUnit(tasks, supplementalTaskIds)) {
    if (basis.every((t) => t.remaining_percent === 0)) ids.push(unitId);
  }
  return ids;
}

/**
 * Task별 실제 완료 시각 (#96, 재계획 입력 completedTaskEnds). task_id → ISO 8601.
 * completions는 저장소 listTaskCompletions 결과 (종료 세션 → 연결 배정 종료 → 기록 시각 순으로 고른 시각).
 *
 * 구현 가정(#96, 설계 정리 D2): 완료 시각은 task 단위 하나로만 넘긴다. 단원 완료 시각이 필요하면 스케줄러가
 *   복습의 기준 과업(review_anchor_task_id)·학습 조각에서 유도한다 (단원 단위 입력을 따로 두지 않음).
 * - 지금 잔여율 0인 Task만 담는다. 학습·인출·복습 모두 (2차 복습 목표일은 1차 복습의 완료 시각에서 계산).
 * - 잔여 0인데 완료 기록이 없으면(정상 경로에서는 없음) 키를 만들지 않음 — now 등으로 시각을 지어내지 않음.
 */
export function completedTaskEnds(tasks: Task[], completions: { task_id: string; completed_at: string }[]): Record<string, string> {
  const done = new Set(tasks.filter((t) => t.remaining_percent === 0).map((t) => t.task_id));
  const out: Record<string, string> = {};
  for (const c of completions) if (done.has(c.task_id)) out[c.task_id] = c.completed_at;
  return out;
}
