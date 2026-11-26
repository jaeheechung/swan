import type { Task } from "@swan/contracts";
import type { ScheduleBlock } from "./index";

const DAY = 86_400_000;
const KST = 9 * 3_600_000;
export const koreaDay = (at: number) => Math.floor((at + KST) / DAY);
export const koreaMidnight = (day: number) => day * DAY - KST;

export function singleUnit(task: Task) {
  const units = new Set(task.items.map((item) => item.scope_ref.kind === "UNIT" ? item.scope_ref.id : undefined));
  return units.size === 1 ? [...units][0] : undefined;
}

export function reviewAnchor(task: Task, tasks: Task[]): string | undefined {
  if (task.review_anchor_task_id) return task.review_anchor_task_id;
  const unit = singleUnit(task);
  if (!unit) return undefined;
  const previous = tasks.filter((other) => other.course_id === task.course_id && singleUnit(other) === unit &&
    (task.round_no === 1 ? other.activity === "LEARN" && other.round_no === 1
      : other.activity === "REVIEW" && other.round_no === task.round_no - 1));
  return previous.length === 1 ? previous[0]!.task_id : undefined;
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
  for (const block of blocks) ends.set(block.task_id, Math.max(ends.get(block.task_id) ?? -Infinity, Date.parse(block.end)));
  for (const task of tasks) {
    const at = actual?.[task.task_id];
    if (task.remaining_percent === 0 && at && Number.isFinite(Date.parse(at))) ends.set(task.task_id, Date.parse(at));
  }
  return ends;
}

export function reviewTargetDay(task: Task, tasks: Task[], ends: Map<string, number>, examDate: string) {
  const anchor = reviewAnchor(task, tasks);
  const at = anchor && ends.get(anchor);
  if (typeof at !== "number") return undefined;
  const from = koreaDay(at);
  const days = koreaDay(Date.parse(examDate + "T00:00:00+09:00")) - from;
  if (days <= 0) return undefined;
  if (task.round_no === 1) return from + firstReviewGap(days);
  const unit = singleUnit(task);
  const remaining = tasks.filter((other) => other.activity === "REVIEW" && other.course_id === task.course_id &&
    other.remaining_percent > 0 && other.round_no >= task.round_no &&
    (unit ? singleUnit(other) === unit : other.series_id === task.series_id)).length;
  return from + Math.round(days / (remaining + 1));
}
