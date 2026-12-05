import type { Task } from "@swan/contracts";
import type { ScheduleBlock, ScheduleInput, ScheduleResult } from "./index";
import { nextReview } from "./interleaving";
import { completionTimes, koreaDay, reviewAnchor, reviewTargetDay, singleUnit } from "./review-target";

import { STEP, StudyTimeline } from "./study-limits";
import type { WorkMeter } from "./budget";
const priority = { HIGH: 0, NORMAL: 1, LOW: 2 };
const iso = (t: number) => new Date(t).toISOString();

export function studyTicks(windows: ScheduleInput["windows"], cutoff: number) {
  const ticks: number[] = [];
  let end = -Infinity, consecutive = 0;
  for (const w of windows) {
    let at = Date.parse(w.start);
    const until = Math.min(Date.parse(w.end), cutoff);
    while (at + STEP <= until) {
      if (at - end >= STEP) consecutive = 0;
      if (consecutive === 6) { at = end + STEP; continue; }
      ticks.push(at);
      end = at += STEP;
      consecutive++;
    }
  }
  return ticks;
}

type Candidate = { task: Task; starts: number[]; target: number; best: number; cost: number };

function matching(options: Candidate[], occupied?: number, skip?: Candidate) {
  const owner = new Map<number, Candidate>();
  function claim(c: Candidate, seen: Set<number>): boolean {
    for (const t of c.starts) {
      if (seen.has(t) || t === occupied) continue;
      seen.add(t);
      const prior = owner.get(t);
      if (!prior || claim(prior, seen)) { owner.set(t, c); return true; }
    }
    return false;
  }
  for (const c of options) if (c !== skip) claim(c, new Set());
  return owner.size;
}

/** Fill free slots around the tasks chosen for the two course-coverage rounds. */
export function reservationDraft(input: ScheduleInput, ticks: number[], mandatory: Task[], meter?: WorkMeter): ScheduleResult | undefined {
  const courses = new Map(input.courses.map(c => [c.course_id, c]));
  const deadlines = new Map(input.courses.map(c => [c.course_id, Date.parse(c.exam_date + "T00:00:00+09:00")]));
  const deadline = (t: Task) => deadlines.get(t.course_id)!;
  const length = (t: Task) => Math.ceil((input.estimatedMinutes[t.task_id] ?? 60) / 10);
  const queue = [...mandatory].sort((a, b) => deadline(a) - deadline(b) ||
    priority[courses.get(a.course_id)!.priority_level] - priority[courses.get(b.course_id)!.priority_level]);
  const demand = new Map(queue.map(t => [t.task_id, length(t)]));
  const done = new Set(input.tasks.filter(t => t.remaining_percent === 0).map(t => t.task_id));
  const learned = new Set(input.completedUnitIds);
  const reviews = input.tasks.filter(t => t.activity === "REVIEW" && t.remaining_percent > 0 && !demand.has(t.task_id));
  const remaining = new Set(reviews);
  const reviewNeeded = new Set(input.reviewNeededUnitIds ?? []);
  const all = [...input.tasks, ...(input.inProgressTasks ?? [])];
  const prereqs = new Map(input.tasks.map(t => {
    const requires = all.filter(p => p.course_id === t.course_id && p.round_no === 1 &&
      ((t.activity !== "LEARN" && p.activity === "LEARN") || (t.activity === "REVIEW" && p.activity === "RECALL")));
    const anchor = t.activity === "REVIEW" ? reviewAnchor(t, input.tasks) : undefined;
    const unit = t.activity === "REVIEW" && singleUnit(t);
    const earlier = unit ? all.filter(p => p.course_id === t.course_id && p.activity === "REVIEW" &&
      p.round_no < t.round_no && singleUnit(p) === unit) : [];
    return [t.task_id, [...requires.map(p => p.task_id), ...earlier.map(p => p.task_id),
      ...(anchor && all.some(p => p.task_id === anchor) ? [anchor] : [])]];
  }));
  const ready = (t: Task) => prereqs.get(t.task_id)!.every(id => done.has(id)) &&
    t.required_unit_ids.every(id => learned.has(id));
  const ends = completionTimes(input.tasks, input.completedTaskEnds, []);
  const blocks: ScheduleBlock[] = [];
  const splits = new Map<string, number>();
  const timeline = new StudyTimeline(input.preservedStudyBlocks);
  function place(t: Task, start: number, n: number, complete: boolean) {
    timeline.place(t.course_id, start, n * STEP);
    const end = start + n * STEP;
    const last = blocks.at(-1);
    if (last?.task_id === t.task_id && Date.parse(last.end) === start) last.end = iso(end);
    else {
      const split = splits.get(t.task_id) ?? 0;
      blocks.push({ task_id: t.task_id, start: iso(start), end: iso(end), split_index: split });
      splits.set(t.task_id, split + 1);
    }
    if (!complete) return;
    done.add(t.task_id); ends.set(t.task_id, end);
    if (t.activity === "LEARN") for (const item of t.items) if (item.scope_ref.kind === "UNIT") learned.add(item.scope_ref.id);
  }
  for (let i = 0; i < ticks.length;) {
    const now = ticks[i]!;
    timeline.advance(now);
    const candidates = [...remaining].filter(t => ready(t) && now < deadline(t));
    if (!queue.length && !candidates.length) break;
    const free = ticks.slice(i);
    const needBy = new Map<number, number>();
    for (const t of queue) needBy.set(deadline(t), (needBy.get(deadline(t)) ?? 0) + demand.get(t.task_id)!);
    let total = 0;
    // A review is safe only if enough unoccupied ten-minute ticks remain before every core deadline.
    const slack = [...needBy.keys()].sort((a,b) => a-b).map(until => {
      total += needBy.get(until)!;
      return { until, room: free.filter(t => t + STEP <= until).length - total };
    });
    // #271 이 칸에서 훑은 양을 배정 엔진과 같은 척도로 센다(budget.ts).
    if (meter) meter.used += free.length * (1 + slack.length) + candidates.length;
    if (slack.some(s => s.room < 0)) return;
    const byLength = new Map<number, number[]>();
    function startsFor(size: number) {
      const saved = byLength.get(size);
      if (saved) return saved;
      const starts: number[] = [];
      for (let j = 0; j + size <= free.length;) {
        const at = free[j]!;
        if (free[j + size - 1] !== at + (size - 1) * STEP) { j++; continue; }
        if (slack.every(s => Math.max(0, Math.min(size, Math.floor((s.until - at) / STEP))) <= s.room)) starts.push(at);
        j += size;
      }
      byLength.set(size, starts);
      return starts;
    }
    const options: Candidate[] = [];
    for (const t of candidates) {
      const size = length(t);
      const starts = startsFor(size).filter(at => at + size * STEP <= deadline(t) &&
        (at !== now || timeline.capacity(t.course_id, now, size * STEP) === size * STEP));
      if (!starts.length) continue;
      const target = reviewTargetDay(t, input.tasks, ends, courses.get(t.course_id)!.exam_date) ?? koreaDay(now);
      const error = (at: number) => Math.abs(koreaDay(at) - target);
      const best = starts.reduce((a, b) => error(a) <= error(b) ? a : b);
      const cost = starts.reduce((m, at) => at === now ? m : Math.min(m, error(at)), Infinity) - error(now);
      options.push({ task: t, target, starts, best, cost });
    }
    let contenders = options.filter(o => o.best === now);
    if (!contenders.length && options.some(o => o.starts.includes(now)) && matching(options, now) < matching(options))
      contenders = options.filter(o => o.starts.includes(now));
    if (contenders.length) {
      // Compare the number of remaining ready reviews that can still take distinct starts.
      const wins = new Map(contenders.map(c => [c, matching(options, now, c)]));
      const checkedSecond = (t: Task) => t.round_no === 2 && reviewNeeded.has(singleUnit(t) ?? "");
      const cmp = (a: Candidate,b: Candidate) => wins.get(b)! - wins.get(a)! ||
        Number(checkedSecond(b.task)) - Number(checkedSecond(a.task)) ||
        priority[courses.get(a.task.course_id)!.priority_level] - priority[courses.get(b.task.course_id)!.priority_level] ||
        (b.cost - a.cost) ||
        a.target - b.target;
      contenders.sort((a,b) => cmp(a,b) || deadline(a.task) - deadline(b.task));
      const tied = contenders.filter(c => cmp(c, contenders[0]!) === 0);
      let peers = tied.map(c => c.task);
      // The student's flag breaks only a real tie for scarce review time, before chapter rotation.
      if (reviewNeeded.size && peers.length > 1) {
        if (matching(tied) < peers.length) {
          const flagged = peers.filter(t => t.round_no === 1 && reviewNeeded.has(singleUnit(t) ?? ""));
          if (flagged.length) peers = flagged;
        }
      }
      const chosen = peers.length > 1 ? peers[nextReview(input, peers, blocks, now, learned)]! : peers[0]!;
      const size = length(chosen);
      place(chosen, now, size, true);
      remaining.delete(chosen);
      i += size;
      continue;
    }
    const t = queue.find(t => now + STEP <= deadline(t) && ready(t) && timeline.capacity(t.course_id, now, STEP) >= STEP);
    if (t) {
      const left = demand.get(t.task_id)! - 1;
      place(t, now, 1, left === 0);
      demand.set(t.task_id, left);
      if (!left) queue.splice(queue.indexOf(t), 1);
    }
    i++;
  }
  if (queue.length) return;
  return { blocks, unplaced: input.tasks.filter(t => t.remaining_percent > 0 && !done.has(t.task_id)).map(t => ({
    task_id: t.task_id, reason: ready(t) ? "NO_CAPACITY" : "PREREQUISITE",
  })) };
}
