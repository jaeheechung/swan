import type { StudyUnit, Task } from "@swan/contracts";
import type { ScheduleBlock, ScheduleInput } from "./index";
import { completionTimes, koreaDay, reviewAnchor, reviewTargetDay, singleUnit } from "./review-target";
import { chooseReviewUnit } from "./review-rotation";
import { studyDayKey } from "./study-day";

// #271 배치 한 번에 수백 번 불리므로 ID 색인을 입력 배열마다 한 번만 만든다(스케줄러는 입력 배열을 고치지 않는다).
const unitIndex = new WeakMap<StudyUnit[], Map<string, StudyUnit>>();
const taskIndex = new WeakMap<Task[], Map<string, Task>>();
function byId<T extends object>(store: WeakMap<T[], Map<string, T>>, list: T[], key: (item: T) => string): Map<string, T> {
  let index = store.get(list);
  if (!index) store.set(list, index = new Map(list.map((item) => [key(item), item])));
  return index;
}

export function nextReview(input: ScheduleInput, pending: Task[], blocks: ScheduleBlock[], at: number, learned: Set<string>) {
  const base = pending[0]!;
  if (base.activity !== "REVIEW" || !input.units) return 0;
  const course = input.courses.find((c) => c.course_id === base.course_id);
  const units = byId(unitIndex, input.units, (unit) => unit.unit_id);
  const unitOf = (t: Task) => units.get(singleUnit(t) ?? "");
  const chapter = unitOf(base)?.chapter_id;
  if (!chapter || !course) return 0;
  const tasks = byId(taskIndex, input.tasks, (t) => t.task_id);
  const ends = completionTimes(input.tasks, input.completedTaskEnds, blocks);
  const finished = (t: Task) => t.remaining_percent === 0 || (ends.get(t.task_id) ?? Infinity) <= at;

  const ready = (t: Task) => {
    if (!t.required_unit_ids.every((id) => learned.has(id))) return false;
    const anchor = reviewAnchor(t, input.tasks);
    if (anchor && (!tasks.has(anchor) || !finished(tasks.get(anchor)!))) return false;
    return !input.tasks.some((other) => other.course_id === t.course_id && other.activity === "REVIEW" &&
      singleUnit(other) === singleUnit(t) && other.round_no < t.round_no && !finished(other));
  };

  // Only tasks contiguous in the existing course/tier priority group may compete for this seat.
  const peers: Task[] = [];
  for (const t of pending) {
    if (t.activity !== "REVIEW" || t.course_id !== base.course_id || t.tier !== base.tier) break;
    if (unitOf(t)?.chapter_id === chapter && ready(t)) peers.push(t);
  }
  if (!peers.length) return 0;
  const day = koreaDay(at);
  const target = (t: Task) => reviewTargetDay(t, input.tasks, ends, course.exam_date);
  // A rotation can only break a tie in spacing. Unknown dates form their own group.
  const firstTarget = target(peers[0]!);
  const known = peers.map(target).filter((value): value is number => value !== undefined);
  const best = firstTarget === undefined ? undefined
    : known.sort((a, b) => Math.abs(a - day) - Math.abs(b - day) || a - b)[0];
  const tied = peers.filter((t) => target(t) === best);
  if (tied.length === 1) return pending.indexOf(tied[0]!);

  const history: { task: Task; at: number }[] = [];
  for (const t of input.tasks) {
    const end = ends.get(t.task_id);
    if (t.remaining_percent === 0 && end !== undefined && end <= at) history.push({ task: t, at: end });
  }
  for (const b of blocks) {
    const task = tasks.get(b.task_id);
    const start = Date.parse(b.start);
    if (task && start < at) history.push({ task, at: start });
  }
  history.sort((a, b) => b.at - a.at);
  const recentUnits: string[] = [];
  const studyDay = studyDayKey(at);
  const seenTasks = new Set<string>();
  for (const previous of history) {
    const t = previous.task, unit = unitOf(t);
    if (studyDayKey(previous.at) !== studyDay || t.activity !== "REVIEW" || t.course_id !== base.course_id ||
      unit?.chapter_id !== chapter) break;
    if (seenTasks.has(t.task_id)) continue;
    seenTasks.add(t.task_id);
    recentUnits.push(unit.unit_id);
  }
  tied.sort((a, b) => unitOf(a)!.display_order - unitOf(b)!.display_order || a.task_id.localeCompare(b.task_id));
  const candidates = [...new Set(tied.map(t => unitOf(t)!.unit_id))];
  const chosen = chooseReviewUnit(candidates, recentUnits);
  return pending.indexOf(tied.find(t => unitOf(t)!.unit_id === chosen)!);
}

/** Different durations can turn a harmless-looking tie into the loss of a later committed task. */
export function preservesCoverage(tasks: Task[], baseline: ScheduleBlock[], rotated: ScheduleBlock[]) {
  const old = new Set(baseline.map((b) => b.task_id)), next = new Set(rotated.map((b) => b.task_id));
  if (next.size < old.size) return false;
  return tasks.every((t) => t.tier !== "CORE" || !old.has(t.task_id) || next.has(t.task_id));
}
