/**
 * 재계획 입력을 만드는 순수 계산 (DB·LLM 없음)
 *
 * - 가용시간에서 실행 중 배정 구간 빼기
 * - 잔여 예상시간 (F08 산식 미정 → 선형 비례 가정)
 * - 실제 학습 완료가 확인된 단원 (선행학습 판단용)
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

/** 실제 학습 완료가 확인된 단원 = 잔여율 0인 LEARN 블록의 UNIT 범위 */
export function completedUnitIds(tasks: Task[]): string[] {
  const ids = new Set<string>();
  for (const t of tasks) {
    if (t.activity !== "LEARN" || t.remaining_percent !== 0) continue;
    for (const item of t.items) if (item.scope_ref.kind === "UNIT") ids.add(item.scope_ref.id);
  }
  return [...ids];
}

/**
 * 단원별 실제 학습 완료 시각 (#96, 재계획 입력 unitCompletedAt). unit_id → UTC ISO 8601.
 * completions는 저장소의 listTaskCompletions 결과 (Task를 처음 잔여율 0으로 만든 수행률 기록의 생성 시각).
 *
 * - completedUnitIds와 같은 규칙(잔여율 0인 LEARN의 UNIT 범위)만 보므로 키는 항상 completedUnitIds의 부분집합.
 *   tasks는 실행 중 배정을 빼기 전의 전체 plan.tasks를 넘긴다 (completedUnitIds와 같게).
 * - 구현 가정(#96): 한 단원을 덮는 LEARN이 여럿이면 가장 이른 완료 시각 — 단원의 완료는 그 학습을 처음 끝낸 때
 *   (선행조건 충족 시점)이고, 이후 F09로 추가한 LEARN은 보강이라 완료 시각을 옮기지 않음.
 * - 구현 가정(#96): 잔여율 0인데 완료 기록이 없는 LEARN(정상 경로에서는 없음)은 키를 만들지 않음 — 완료 단원으로는
 *   남지만(completedUnitIds) now 등으로 시각을 지어내지 않음.
 * - 구현 가정(#96): 완료 기록을 고치는 기능이 생기면 이 규칙을 다시 봐야 함 (지금 기록은 수정되지 않음).
 */
export function unitCompletedAt(tasks: Task[], completions: { task_id: string; completed_at: string }[]): Record<string, string> {
  const byTask = new Map(completions.map((c) => [c.task_id, c.completed_at]));
  const out: Record<string, string> = {};
  for (const t of tasks) {
    if (t.activity !== "LEARN" || t.remaining_percent !== 0) continue;
    const at = byTask.get(t.task_id);
    if (at === undefined) continue;
    for (const item of t.items) {
      if (item.scope_ref.kind !== "UNIT") continue;
      const id = item.scope_ref.id;
      const prev = out[id];
      if (prev === undefined || new Date(at).getTime() < new Date(prev).getTime()) out[id] = at;
    }
  }
  return out;
}
