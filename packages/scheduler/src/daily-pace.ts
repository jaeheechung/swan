import type { Task } from "@swan/contracts";
import type { TimeWindow } from "./availability-intervals";
import { MAX_BLOCK_MINUTES, STEP } from "./study-limits";

const DAY = 86_400_000;
// 학습일은 한국 시각 06:00에 바뀐다 (study-day.ts와 같은 경계, DESIGN §5).
const STUDY_DAY_SHIFT = 3 * 3_600_000;
export const paceDay = (at: number) => Math.floor((at + STUDY_DAY_SHIFT) / DAY);
export const paceDayStart = (day: number) => day * DAY - STUDY_DAY_SHIFT;

/** 학습일별 가용분. until(과목 마감) 이후 구간은 세지 않는다. */
function dayCapacity(windows: readonly TimeWindow[], until: number) {
  const byDay = new Map<number, number>();
  for (const w of windows) {
    for (let at = w.start; at < Math.min(w.end, until);) {
      const next = Math.min(w.end, until, paceDayStart(paceDay(at) + 1));
      byDay.set(paceDay(at), (byDay.get(paceDay(at)) ?? 0) + (next - at) / 60_000);
      at = next;
    }
  }
  return [...byDay.values()].filter(m => m >= STEP / 60_000).sort((a, b) => a - b);
}

/** Σ min(capacity[i], q) ≥ work인 가장 작은 q(10분 단위). 가용분 합이 모자라면 undefined. */
function waterLevel(capacity: readonly number[], work: number) {
  let rest = work;
  for (let i = 0; i < capacity.length; i++) {
    const level = rest / (capacity.length - i);
    if (level <= capacity[i]!) return Math.ceil(level / 10) * 10;
    rest -= capacity[i]!;
  }
  return rest <= 0 ? 0 : undefined;
}

/**
 * #230 여유가 있을 때 하루에 새로 시작할 학습·기출 분량의 상한(분).
 *
 * 구현 가정: "고르게"는 학습일별 배정 분(分)을 기준으로 한다. 남은 전체 과업(학습·기출·복습)의 분량을
 * 가용시간에 물 채우듯 나눴을 때의 수위 q, 즉 Σ min(그날 가용분, q) ≥ 분량이 되는 가장 작은 q(10분 단위)를 쓴다.
 * 과목마다 마감(시험일 0시)이 다르므로 마감 E마다 "E까지 끝내야 하는 과업 분량"을 "E 전 가용분"으로 나눈 수위를
 * 각각 구하고 그중 가장 큰 값을 쓴다 — 시험이 이른 과목이 있어도 q가 그 과목을 끝낼 수 없을 만큼 낮아지지 않는다.
 * 어느 마감에서든 분량이 가용분보다 많거나, q가 가장 넉넉한 날의 가용분 이상이면 상한이 필요 없으므로 undefined.
 */
export function dailyPace(windows: readonly TimeWindow[], tasks: readonly Task[],
  estimatedMinutes: Readonly<Record<string, number>>, deadlineOf: (courseId: string) => number): number | undefined {
  const pending = tasks.filter(t => t.remaining_percent > 0);
  if (!pending.some(t => t.activity !== "REVIEW")) return undefined;
  const work = new Map<number, number>();
  for (const t of pending) {
    const until = deadlineOf(t.course_id);
    work.set(until, (work.get(until) ?? 0) + Math.ceil((estimatedMinutes[t.task_id] ?? MAX_BLOCK_MINUTES) / 10) * 10);
  }
  let total = 0, pace = 0, widest = 0;
  for (const until of [...work.keys()].sort((a, b) => a - b)) {
    total += work.get(until)!;
    const capacity = dayCapacity(windows, until);
    const level = waterLevel(capacity, total);
    if (level === undefined) return undefined;
    pace = Math.max(pace, level);
    widest = Math.max(widest, capacity.at(-1) ?? 0);
  }
  return pace < widest ? pace : undefined;
}
