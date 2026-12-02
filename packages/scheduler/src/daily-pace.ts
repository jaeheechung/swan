import type { Task } from "@swan/contracts";
import type { TimeWindow } from "./availability-intervals";
import { MAX_BLOCK_MINUTES, STEP } from "./study-limits";

const DAY = 86_400_000;
// 학습일은 한국 시각 06:00에 바뀐다 (study-day.ts와 같은 경계, DESIGN §5).
const STUDY_DAY_SHIFT = 3 * 3_600_000;
export const paceDay = (at: number) => Math.floor((at + STUDY_DAY_SHIFT) / DAY);
export const paceDayStart = (day: number) => day * DAY - STUDY_DAY_SHIFT;

/**
 * #230 여유가 있을 때 하루에 새로 시작할 학습·기출 분량의 상한(분).
 *
 * 구현 가정: "고르게"는 학습일별 배정 분(分)을 기준으로 한다. 남은 전체 과업(학습·기출·복습)의 분량을
 * 마지막 시험 전 가용시간에 물 채우듯 나눴을 때의 수위 q, 즉 Σ min(그날 가용분, q) ≥ 전체 분량이 되는
 * 가장 작은 q(10분 단위)를 쓴다. 가용시간이 q보다 적은 날은 그날 가용분까지만 센다.
 * q가 가장 넉넉한 날의 가용분 이상이면 상한이 묶이지 않으므로 undefined를 돌려준다.
 */
export function dailyPace(windows: readonly TimeWindow[], tasks: readonly Task[],
  estimatedMinutes: Readonly<Record<string, number>>, horizon: number): number | undefined {
  const pending = tasks.filter(t => t.remaining_percent > 0);
  if (!pending.some(t => t.activity !== "REVIEW")) return undefined;
  const work = pending.reduce((sum, t) =>
    sum + Math.ceil((estimatedMinutes[t.task_id] ?? MAX_BLOCK_MINUTES) / 10) * 10, 0);
  const byDay = new Map<number, number>();
  for (const w of windows) {
    for (let at = w.start; at < Math.min(w.end, horizon);) {
      const next = Math.min(w.end, horizon, (paceDay(at) + 1) * DAY - STUDY_DAY_SHIFT);
      byDay.set(paceDay(at), (byDay.get(paceDay(at)) ?? 0) + (next - at) / 60_000);
      at = next;
    }
  }
  const capacity = [...byDay.values()].filter(m => m >= STEP / 60_000).sort((a, b) => a - b);
  if (!capacity.length) return undefined;
  let rest = work;
  for (let i = 0; i < capacity.length; i++) {
    const days = capacity.length - i;
    const level = rest / days;
    if (level > capacity[i]!) { rest -= capacity[i]!; continue; }
    const pace = Math.ceil(level / 10) * 10;
    return pace < capacity.at(-1)! ? pace : undefined;
  }
  return undefined;
}
