/**
 * 재계획 입력을 만드는 순수 계산 (DB·LLM 없음)
 *
 * - 가용시간에서 실행 중 배정 구간 빼기
 * - 잔여 예상시간 (F08 산식 미정 → 선형 비례 가정)
 * - 실제 학습 완료가 확인된 단원과 그 완료 시각 (선행학습 판단·#96)
 */
import type { Task } from "@swan/contracts";

export interface Interval {
  start: string;
  end: string;
}

/**
 * 구간들(windows)에서 다른 구간들(busy)이 겹치는 부분을 뺍니다. 결과는 시작 시각 순.
 * 지난 시간 잘라내기는 스케줄러가 now 기준으로 합니다 (§9-11).
 */
export function subtractIntervals(windows: Interval[], busy: Interval[]): Interval[] {
  const toMs = (i: Interval) => ({ s: new Date(i.start).getTime(), e: new Date(i.end).getTime() });
  const cuts = busy.map(toMs).filter((b) => b.e > b.s).sort((a, b) => a.s - b.s);
  const out: { s: number; e: number }[] = [];
  for (const w of windows.map(toMs)) {
    let pieces = [w];
    for (const c of cuts) {
      pieces = pieces.flatMap((p) => {
        if (c.e <= p.s || c.s >= p.e) return [p];
        const left = { s: p.s, e: c.s };
        const right = { s: c.e, e: p.e };
        return [left, right].filter((x) => x.e > x.s);
      });
    }
    out.push(...pieces.filter((p) => p.e > p.s));
  }
  return out
    .sort((a, b) => a.s - b.s)
    .map((p) => ({ start: new Date(p.s).toISOString(), end: new Date(p.e).toISOString() }));
}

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
 * 단원마다 "그 단원의 학습"으로 보는 LEARN 블록 (completedUnitIds·unitCompletedAt 공용, #96 인계 메모).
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
 * 단원별 실제 학습 완료 시각 (#96, 재계획 입력 unitCompletedAt). unit_id → UTC ISO 8601.
 * completions는 저장소의 listTaskCompletions 결과 (Task를 처음 잔여율 0으로 만든 수행률 기록의 생성 시각).
 *
 * - completedUnitIds와 같은 규칙으로 완료된 단원만 보므로 키는 항상 completedUnitIds의 부분집합.
 *   tasks는 실행 중 배정을 빼기 전의 전체 plan.tasks를 넘긴다 (completedUnitIds와 같게).
 * - 첫 학습이 여러 블록으로 나뉘었으면 마지막 조각을 끝낸 시각(가장 늦은 완료 시각) — 단원 전체를 처음 다 배운 때.
 *   A1 100%·A2 70%이면 시각 없음, A2의 잔여까지 끝내면 그 기록 시각 (#96 인계 메모).
 * - 구현 가정(#96): 추가 요청(F09)으로 만든 LEARN·2회독 이상은 보강이라 완료 시각을 옮기지 않음 (learnBasisByUnit).
 * - 구현 가정(#96): 그 단원의 학습 블록 중 하나라도 완료 기록이 없으면(잔여 0인데 기록 없음, 정상 경로에서는 없음) 키를
 *   만들지 않음 — 완료 단원으로는 남지만(completedUnitIds) now 등으로 시각을 지어내지 않음.
 * - 구현 가정(#96): 완료 기록을 고치는 기능이 생기면 이 규칙을 다시 봐야 함 (지금 기록은 수정되지 않음).
 */
export function unitCompletedAt(
  tasks: Task[],
  completions: { task_id: string; completed_at: string }[],
  supplementalTaskIds: ReadonlySet<string> = new Set(),
): Record<string, string> {
  const byTask = new Map(completions.map((c) => [c.task_id, c.completed_at]));
  const out: Record<string, string> = {};
  for (const [unitId, basis] of learnBasisByUnit(tasks, supplementalTaskIds)) {
    if (!basis.every((t) => t.remaining_percent === 0)) continue;
    const times = basis.map((t) => byTask.get(t.task_id));
    if (times.some((at) => at === undefined)) continue;
    out[unitId] = (times as string[]).reduce((a, b) => (new Date(b).getTime() > new Date(a).getTime() ? b : a));
  }
  return out;
}
