import type { Task } from "@swan/contracts";
import type { ScheduleBlock } from "./index";
import { instant } from "./study-limits";

const DAY = 86_400_000;
const KST = 9 * 3_600_000;
export const koreaDay = (at: number) => Math.floor((at + KST) / DAY);
export const koreaMidnight = (day: number) => day * DAY - KST;

// #271 배정 엔진이 같은 과업의 단원·기준 과업·남은 차수를 수십만 번 다시 계산하므로 과업 객체별로 기억한다.
// 구현 가정: 스케줄러는 입력 Task와 과업 배열을 고치지 않는다(같은 객체면 같은 답). 객체가 사라지면 기억도 사라진다.
const unitMemo = new WeakMap<Task, string | undefined>();
const anchorMemo = new WeakMap<Task[], WeakMap<Task, string | undefined>>();
const laterRoundsMemo = new WeakMap<Task[], WeakMap<Task, number>>();
const pendingMemo = new WeakMap<Task[], Set<string>>();

function memoized<V>(store: WeakMap<Task[], WeakMap<Task, V>>, tasks: Task[], task: Task, compute: () => V): V {
  let memo = store.get(tasks);
  if (!memo) store.set(tasks, memo = new WeakMap());
  if (memo.has(task)) return memo.get(task)!;
  const value = compute();
  memo.set(task, value);
  return value;
}

export function singleUnit(task: Task) {
  if (unitMemo.has(task)) return unitMemo.get(task);
  const units = new Set(task.items.map((item) => item.scope_ref.kind === "UNIT" ? item.scope_ref.id : undefined));
  const unit = units.size === 1 ? [...units][0] : undefined;
  unitMemo.set(task, unit);
  return unit;
}

export function reviewAnchor(task: Task, tasks: Task[]): string | undefined {
  return memoized(anchorMemo, tasks, task, () => findReviewAnchor(task, tasks));
}

function findReviewAnchor(task: Task, tasks: Task[]): string | undefined {
  const explicit = task.review_anchor_task_id;
  const unit = singleUnit(task);
  if (explicit && task.round_no !== 2) return explicit;
  if (!unit) return undefined;
  const previous = tasks.filter((other) => other.course_id === task.course_id && singleUnit(other) === unit &&
    (task.round_no === 1 ? other.activity === "LEARN" && other.round_no === 1
      : other.activity === "REVIEW" && other.round_no === task.round_no - 1));
  if (explicit && previous.some((t) => t.task_id === explicit)) return explicit;
  if (previous.length === 1) return previous[0]!.task_id;
  // A replan may omit the completed first review. Its explicit ID can still refer to completion history.
  if (explicit && !previous.length && !tasks.some((t) => t.task_id === explicit)) return explicit;
  return undefined;
}

/** Discard impossible second reviews before the allocator reserves any time for them. */
export function missingFirstReviewIds(tasks: Task[], actual: Record<string, string> | undefined) {
  const ids = new Set(tasks.map((t) => t.task_id));
  const blocked = new Set<string>();
  for (const t of tasks) {
    if (t.activity !== "REVIEW" || t.round_no !== 2 || t.remaining_percent === 0) continue;
    const first = reviewAnchor(t, tasks);
    if (!first || (!ids.has(first) && !Number.isFinite(Date.parse(actual?.[first] ?? "")))) blocked.add(t.task_id);
  }
  return blocked;
}

/** Calendar-day estimates (including short/long extrapolation) are SWAN MVP design values. */
export function firstReviewGap(days: number): number {
  const points = [[0, 0], [10, 3], [43, 8], [82, 12], [377, 27]] as const;
  for (let i = 1; i < points.length; i++) {
    const [end, gap] = points[i]!;
    if (days > end) continue;
    const [start, previous] = points[i - 1]!;
    return Math.round(previous + Math.max(0, days - start) * (gap - previous) / (end - start));
  }
  return 27;
}

export function completionTimes(tasks: Task[], actual: Record<string, string> | undefined, blocks: ScheduleBlock[]) {
  const ends = new Map<string, number>();
  for (const block of blocks) ends.set(block.task_id, Math.max(ends.get(block.task_id) ?? -Infinity, instant(block.end)));
  let pending = pendingMemo.get(tasks);
  if (!pending) pendingMemo.set(tasks, pending = new Set(tasks.filter((task) => task.remaining_percent > 0).map((task) => task.task_id)));
  for (const [id, timestamp] of Object.entries(actual ?? {})) {
    const at = instant(timestamp);
    if (!pending.has(id) && Number.isFinite(at)) ends.set(id, at);
  }
  return ends;
}

export function reviewTargetDay(task: Task, tasks: Task[], ends: Map<string, number>, examDate: string) {
  const anchor = reviewAnchor(task, tasks);
  const at = anchor && ends.get(anchor);
  if (typeof at !== "number") return undefined;
  const from = koreaDay(at);
  const days = koreaDay(instant(examDate + "T00:00:00+09:00")) - from;
  if (days <= 0) return undefined;
  if (task.round_no === 1) return from + firstReviewGap(days);
  const unit = singleUnit(task);
  const remaining = memoized(laterRoundsMemo, tasks, task, () => tasks.filter((other) => other.activity === "REVIEW" &&
    other.course_id === task.course_id && other.remaining_percent > 0 && other.round_no >= task.round_no &&
    (unit ? singleUnit(other) === unit : other.series_id === task.series_id)).length);
  return from + Math.round(days / (remaining + 1));
}
