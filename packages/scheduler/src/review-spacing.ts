import type { Task } from "@swan/contracts";
import type { AvailabilityWindow, ScheduleBlock, ScheduleInput, ScheduleResult } from "./index";
import { completionTimes, koreaDay, koreaMidnight, reviewAnchor, reviewTargetDay, singleUnit } from "./review-target";
import { instant, isoOf, respectsStudyLimits } from "./study-limits";
import { REVIEW_SEARCH_WORK_LIMIT, searchBudget, type WorkMeter } from "./budget";

export type Allocate = (input: ScheduleInput) => ScheduleResult;

/**
 * #271 복습 자리 다툼(resolveReviewContention)에서 두 복습의 자리를 바꿔 보는 끼워 보기 횟수 상한.
 * 구현 가정: 시간이 아니라 횟수(와 budget.ts의 일의 양)로 잘라 같은 입력이면 같은 결과다. 상한에 닿으면 남은 비교를 건너뛰고, 그때까지 고친
 * 유효한 시간표를 쓴다(보류된 복습을 빈자리에 넣는 단계는 상한과 관계없이 계속한다).
 * 이슈 표의 입력에서는 이 단계 한 번에 많아야 약 1만 5천 번 끼워 본다.
 */
export const MAX_CONTENTION_FITS = 30_000;
type FitReview = (task: Task, occupied: ScheduleBlock[], after: number, before: number) => ScheduleBlock[];
const iso = isoOf;
const timeOrder = (a: ScheduleBlock, b: ScheduleBlock) => instant(a.start) - instant(b.start);

function freeWindows(windows: AvailabilityWindow[], occupied: ScheduleBlock[], after: number, before: number) {
  const free: AvailabilityWindow[] = [];
  const busy = occupied.map((block) => [instant(block.start), instant(block.end)] as const);
  // #271 이미 지난 배정은 다음 구간에도 영향이 없으므로 건너뛴다(앞에서부터 다시 훑던 것과 결과가 같다).
  let skip = 0, lastStart = -Infinity;
  for (const window of windows) {
    let start = Math.max(after, instant(window.start));
    const end = Math.min(before, instant(window.end));
    if (start >= end) continue;
    if (start < lastStart) skip = 0;
    lastStart = start;
    while (skip < busy.length && busy[skip]![1] <= start) skip++;
    for (let i = skip; i < busy.length; i++) {
      const [left, right] = busy[i]!;
      if (left >= end) break;
      if (left > start && start < end) free.push({ start: iso(start), end: iso(left) });
      start = Math.max(start, right);
      if (start >= end) break;
    }
    if (start < end) free.push({ start: iso(start), end: iso(end) });
  }
  return free;
}

function rankedDays(windows: AvailabilityWindow[], floor: number, deadline: number, target: number | undefined) {
  const days = new Set<number>();
  for (const window of windows) {
    const first = koreaDay(Math.max(floor, Date.parse(window.start)));
    const last = koreaDay(Math.min(deadline, Date.parse(window.end)) - 1);
    for (let day = first; day <= last; day++) days.add(day);
  }
  return [...days].sort((a, b) => target === undefined ? a - b : Math.abs(a - target) - Math.abs(b - target) || a - b);
}

export function reviewFitter(input: ScheduleInput, allocate: Allocate) {
  const courseIds = new Map(input.tasks.map(t => [t.task_id, t.course_id]));
  const validCalendar = (calendar: ScheduleBlock[]) => respectsStudyLimits(calendar, courseIds, input.preservedStudyBlocks);
  // Place the review around fixed work, counting study and rests on both sides of each free window.
  const fit: FitReview = (task, occupied, after, before) => {
    const windows = freeWindows(input.windows, occupied, after, before);
    if (!windows.length) return [];
    const fixed = occupied.map(b => ({ start: b.start, end: b.end, course_id: courseIds.get(b.task_id)! }));
    return allocate({ ...input, tasks: [task], windows, completedUnitIds: task.required_unit_ids,
      preservedStudyBlocks: [...(input.preservedStudyBlocks ?? []), ...fixed] }).blocks;
  };
  return { fit, validCalendar };
}

export function spaceReviews(input: ScheduleInput, baseline: ScheduleResult, allocate: Allocate, meter?: WorkMeter): ScheduleResult {
  const byId = new Map(input.tasks.map((t) => [t.task_id, t]));
  const courses = new Map(input.courses.map((c) => [c.course_id, c]));
  const readyAt = Date.parse(input.now);
  const anchorOf = (task: Task) => reviewAnchor(task, input.tasks);
  const groups = new Map<string, Task[]>();
  // Keep the allocation order between independent review chains (including chapter tie-breaks).
  for (const b of baseline.blocks) {
    const task = byId.get(b.task_id)!;
    if (b.split_index !== 0 || task.activity !== "REVIEW" || task.tier === "CORE" || !anchorOf(task)) continue;
    let root = task;
    const visited = new Set<string>([root.task_id]);
    for (;;) {
      const parent = byId.get(anchorOf(root) ?? "");
      if (!parent || visited.has(parent.task_id) || parent.activity !== "REVIEW" || parent.remaining_percent === 0) break;
      visited.add(parent.task_id);
      root = parent;
    }
    const key = root.task_id;
    const group = groups.get(key) ?? [];
    group.push(task);
    groups.set(key, group);
  }

  const { fit, validCalendar } = reviewFitter(input, allocate);
  let blocks = baseline.blocks;
  const unplaced = [...baseline.unplaced];
  for (const group of groups.values()) {
    const ids = new Set(group.map((t) => t.task_id));
    const occupied = blocks.filter((b) => !ids.has(b.task_id)).sort(timeOrder);
    const ends = completionTimes(input.tasks, input.completedTaskEnds, occupied);
    const course = courses.get(group[0]!.course_id);
    if (!course) continue;
    let deadline = Date.parse(course.exam_date + "T00:00:00+09:00");
    for (const b of occupied) {
      const dependent = byId.get(b.task_id)!;
      if (dependent.activity === "REVIEW" && ids.has(anchorOf(dependent) ?? "")) deadline = Math.min(deadline, Date.parse(b.start));
    }
    // A missing actual timestamp does not undo a recorded completion. It simply supplies no target date.
    let floor = readyAt;
    for (const t of input.tasks) {
      if (t.course_id === course.course_id && t.activity !== "REVIEW" && t.round_no === 1) {
        floor = Math.max(floor, ends.get(t.task_id) ?? readyAt);
      }
    }
    const phaseEnd = floor;
    const chain = [...group].sort((a, b) => a.round_no - b.round_no);
    const placed: ScheduleBlock[] = [];
    let valid = true;
    for (let i = 0; i < chain.length; i++) {
      const task = chain[i]!;
      const anchor = anchorOf(task)!;
      if (!ends.has(anchor) && byId.get(anchor)?.remaining_percent !== 0) { valid = false; break; }
      floor = Math.max(floor, ends.get(anchor) ?? readyAt);
      const target = reviewTargetDay(task, input.tasks, ends, course.exam_date);
      const ranked = rankedDays(input.windows, floor, deadline, target);
      let found = false;
      for (const day of ranked) {
        const busy = [...occupied, ...placed].sort(timeOrder);
        const candidate = fit(task, busy, Math.max(floor, koreaMidnight(day)), deadline);
        if (!candidate.length || koreaDay(Date.parse(candidate[0]!.start)) !== day) continue;
        // A better first date must still leave room for the already allocated subsequent rounds.
        let tail = [...busy, ...candidate].sort(timeOrder);
        let end = Date.parse(candidate.at(-1)!.end);
        let covered = true;
        for (const later of chain.slice(i + 1)) {
          const next = fit(later, tail, end, deadline);
          if (!next.length) { covered = false; break; }
          end = Date.parse(next.at(-1)!.end);
          tail = [...tail, ...next].sort(timeOrder);
        }
        if (!covered) continue;
        placed.push(...candidate);
        floor = Date.parse(candidate.at(-1)!.end);
        ends.set(task.task_id, floor);
        found = true;
        break;
      }
      if (!found) { valid = false; break; }
    }
    if (valid) {
      const trial = [...occupied, ...placed].sort(timeOrder);
      if (validCalendar(trial)) blocks = trial;
    } else {
      // Keep existing assignments when safe. Never leave a held/missing anchor or a late start as a valid dependency.
      const oldEnds = completionTimes(input.tasks, input.completedTaskEnds, blocks);
      for (const task of chain) {
        const anchor = anchorOf(task)!;
        const first = blocks.find((b) => b.task_id === task.task_id);
        const last = oldEnds.get(task.task_id);
        const anchorEnd = oldEnds.get(anchor);
        if (first && last !== undefined && last <= deadline && Date.parse(first.start) >= phaseEnd && (anchorEnd !== undefined
          ? anchorEnd <= Date.parse(first.start) : byId.get(anchor)?.remaining_percent === 0)) continue;
        blocks = blocks.filter((b) => b.task_id !== task.task_id);
        oldEnds.delete(task.task_id);
        unplaced.push({ task_id: task.task_id, reason: last !== undefined && last > deadline ? "NO_CAPACITY" : "PREREQUISITE" });
      }
    }
  }
  if (!validCalendar(blocks)) return baseline;
  return resolveReviewContention(input, { ...baseline, blocks, unplaced }, fit, validCalendar, meter);
}

/** Compare concrete alternative placements for two reviews. All other assigned work remains reserved. */
function resolveReviewContention(input: ScheduleInput, initial: ScheduleResult, fitReview: FitReview,
  validCalendar: (blocks: ScheduleBlock[]) => boolean, meter?: WorkMeter): ScheduleResult {
  const exhausted = searchBudget(meter, REVIEW_SEARCH_WORK_LIMIT);
  const fits = { used: 0 };
  const fit: FitReview = (...args) => {
    fits.used++;
    return fitReview(...args);
  };
  const byId = new Map(input.tasks.map((t) => [t.task_id, t]));
  const courses = new Map(input.courses.map((c) => [c.course_id, c]));
  const flagged = new Set(input.reviewNeededUnitIds ?? []);
  const initialHold = new Map(initial.unplaced.map((h) => [h.task_id, h.reason]));
  const allReviews = input.tasks.filter((t) => t.activity === "REVIEW");
  const reviews = allReviews.filter((t) => t.tier !== "CORE" && t.remaining_percent > 0 &&
    initialHold.get(t.task_id) !== "PREREQUISITE" && courses.has(t.course_id)).sort((a, b) => a.round_no - b.round_no);
  const dependency = new Map(allReviews.map((t) => [t.task_id, reviewAnchor(t, input.tasks)]));
  const dependsOn = (task: Task, id: string) => dependency.get(task.task_id) === id;
  const priority = (t: Task) => courses.get(t.course_id)?.priority_level ?? "NORMAL";
  const marked = (t: Task) => flagged.has(singleUnit(t) ?? "");
  let blocks = initial.blocks;
  const facts = (calendar: ScheduleBlock[]) => {
    const ends = completionTimes(input.tasks, input.completedTaskEnds, calendar);
    const starts = new Map(calendar.filter((b) => b.split_index === 0).map((b) => [b.task_id, Date.parse(b.start)]));
    const targets = new Map(reviews.map((t) => [t.task_id, reviewTargetDay(t, input.tasks, ends, courses.get(t.course_id)!.exam_date)]));
    return { ends, starts, targets };
  };
  type Facts = ReturnType<typeof facts>;
  const score = ({ starts, targets, ends }: Facts, contestants: Task[], seatDay: number) => {
    const placed = reviews.filter((t) => starts.has(t.task_id));
    const error = (t: Task) => Math.abs(koreaDay(starts.get(t.task_id)!) - (targets.get(t.task_id) ?? koreaDay(starts.get(t.task_id)!)));
    const covered = (round: number) => new Set(allReviews.filter((t) => t.round_no === round &&
      (t.remaining_percent === 0 || starts.has(t.task_id))).map((t) => t.course_id));
    const firstCourses = covered(1);
    for (const t of allReviews) {
      const first = dependency.get(t.task_id);
      if (t.round_no === 2 && first && !byId.has(first) && ends.has(first)) firstCourses.add(t.course_id);
    }
    const levels = ["HIGH", "NORMAL", "LOW"] as const;
    const values = [-firstCourses.size];
    for (const level of levels) values.push(-[...firstCourses].filter((id) => courses.get(id)?.priority_level === level).length);
    values.push(-covered(2).size, -placed.length);
    if (contestants.every((t) => t.round_no === 2)) {
      const checked = contestants.filter(marked);
      if (checked.length === 1) {
        const t = checked[0]!, start = starts.get(t.task_id);
        // If both fit, the checked unit takes its closest date; with one seat it takes the seat.
        values.push(start === undefined ? 0 : -1, start === undefined ? 0 : error(t), start === undefined ? 0 : koreaDay(start));
      }
    }
    for (const level of levels) values.push(-placed.filter((t) => priority(t) === level).length);
    const kept = contestants.filter((t) => starts.has(t.task_id));
    // At equal priority, the earlier target breaks a last-seat tie before the first-review check.
    if (kept.length === 1) values.push(targets.get(kept[0]!.task_id) ?? Infinity, kept[0]!.round_no === 1 && marked(kept[0]!) ? -1 : 0);
    for (const level of levels) values.push(placed.filter((t) => priority(t) === level).reduce((sum, t) => sum + error(t), 0));
    if (kept.length === 2) {
      const atSeat = kept.filter((t) => koreaDay(starts.get(t.task_id)!) === seatDay);
      values.push(atSeat.length === 1 ? targets.get(atSeat[0]!.task_id) ?? Infinity : Infinity);
    }
    return values;
  };
  const isBetter = (a: number[], b: number[]) => {
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
    return false;
  };
  const bestFit = (task: Task, occupied: ScheduleBlock[], state: Facts) => {
    const course = courses.get(task.course_id);
    const anchor = dependency.get(task.task_id);
    if (!course || !anchor || (!state.ends.has(anchor) && byId.get(anchor)?.remaining_percent !== 0)) return [];
    let floor = Math.max(Date.parse(input.now), state.ends.get(anchor) ?? -Infinity);
    let deadline = Date.parse(course.exam_date + "T00:00:00+09:00");
    for (const t of input.tasks) {
      if (t.course_id !== course.course_id) continue;
      if (t.activity !== "REVIEW" && t.round_no === 1) {
        if (t.remaining_percent > 0 && !state.ends.has(t.task_id)) return [];
        floor = Math.max(floor, state.ends.get(t.task_id) ?? -Infinity);
      }
      if (dependsOn(t, task.task_id)) deadline = Math.min(deadline, state.starts.get(t.task_id) ?? Infinity);
    }
    const target = state.targets.get(task.task_id);
    for (const day of rankedDays(input.windows, floor, deadline, target)) {
      const candidate = fit(task, occupied, Math.max(floor, koreaMidnight(day)), deadline);
      if (candidate.length && koreaDay(Date.parse(candidate[0]!.start)) === day) return candidate;
    }
    return [];
  };
  let state = facts(blocks);
  for (const task of reviews) {
    const goal = state.targets.get(task.task_id);
    let start = state.starts.get(task.task_id);
    const freeOfTask = blocks.filter((b) => b.task_id !== task.task_id);
    if (start === undefined) {
      const available = bestFit(task, freeOfTask, state);
      if (available.length) {
        blocks = [...freeOfTask, ...available].sort(timeOrder);
        state = facts(blocks);
        start = state.starts.get(task.task_id);
      }
    }
    if (start !== undefined && (goal === undefined || koreaDay(start) === goal)) continue;
    for (const other of reviews) {
      // #271 자리 다툼 비교는 더 나은 날짜를 찾는 선택 단계다. 끼워 보기 예산을 다 쓰면 지금까지의 유효한 시간표를 쓴다.
      if (fits.used >= MAX_CONTENTION_FITS || exhausted()) break;
      if (task === other || dependsOn(task, other.task_id) || dependsOn(other, task.task_id)) continue;
      const occupiedStart = state.starts.get(other.task_id);
      if (occupiedStart === undefined) continue;
      // Only try competing dates that could bring this review closer; equal error favors the earlier date.
      if (start !== undefined && goal !== undefined && (Math.abs(koreaDay(occupiedStart) - goal) > Math.abs(koreaDay(start) - goal) ||
        koreaDay(start) === koreaDay(occupiedStart))) continue;
      const occupied = freeOfTask.filter((b) => b.task_id !== other.task_id);
      const first = bestFit(task, occupied, state);
      if (!first.length) continue;
      const reserved = [...occupied, ...first].sort(timeOrder);
      const second = bestFit(other, reserved, state);
      if (!second.length && input.tasks.some((t) => dependsOn(t, other.task_id) && state.starts.has(t.task_id))) continue;
      const trial = [...reserved, ...second].sort(timeOrder);
      const next = facts(trial), contestants = [task, other];
      const seatDay = koreaDay(occupiedStart);
      if (!isBetter(score(next, contestants, seatDay), score(state, contestants, seatDay)) || !validCalendar(trial)) continue;
      blocks = trial;
      state = next;
      break;
    }
  }
  const candidateIds = new Set(reviews.map((t) => t.task_id));
  const unplaced = initial.unplaced.filter((h) => !candidateIds.has(h.task_id));
  for (const t of reviews) {
    if (state.starts.has(t.task_id)) continue;
    const anchor = dependency.get(t.task_id);
    const waiting = anchor && !state.ends.has(anchor) && byId.get(anchor)?.remaining_percent !== 0;
    unplaced.push({ task_id: t.task_id, reason: waiting ? "PREREQUISITE" : "NO_CAPACITY" });
  }
  return { ...initial, blocks, unplaced };
}
