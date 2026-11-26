import type { Task } from "@swan/contracts";
import type { ScheduleBlock, ScheduleInput, ScheduleResult } from "./index";
import { nextReview } from "./interleaving";
import { completionTimes, koreaDay, reviewAnchor, reviewTargetDay, singleUnit } from "./review-target";

const STEP = 10 * 60_000;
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

export interface Reservation { start: number; length: number }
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

/** Repack the incumbent core tasks into study ticks, reserving complete review slots before consuming a core tick. */
export function reservationDraft(input: ScheduleInput, ticks: number[], core: Task[], bookings: Map<string, Reservation>,
  keep?: Set<string>): ScheduleResult | undefined {
  const courses = new Map(input.courses.map(c => [c.course_id, c]));
  const deadlines = new Map(input.courses.map(c => [c.course_id, Date.parse(c.exam_date + "T00:00:00+09:00")]));
  const deadline = (t: Task) => deadlines.get(t.course_id)!;
  const length = (t: Task) => Math.ceil((input.estimatedMinutes[t.task_id] ?? 60) / 10);
  const limit = (t: Task) => Math.min(deadline(t), bookings.get(t.course_id)?.start ?? Infinity);
  const queue = [...core].sort((a, b) => limit(a) - limit(b) || deadline(a) - deadline(b) ||
    priority[courses.get(a.course_id)!.priority_level] - priority[courses.get(b.course_id)!.priority_level]);
  const demand = new Map(queue.map(t => [t.task_id, length(t)]));
  const done = new Set(input.tasks.filter(t => t.remaining_percent === 0).map(t => t.task_id));
  const learned = new Set(input.completedUnitIds);
  const reviews = input.tasks.filter(t => t.activity === "REVIEW" && t.remaining_percent > 0 && !demand.has(t.task_id));
  const remaining = new Set(reviews);
  const reviewNeeded = new Set(input.reviewNeededUnitIds ?? []);
  for (const t of input.tasks) {
    if (t.activity === "REVIEW" && t.round_no === 1 && t.remaining_percent === 0) reviewNeeded.delete(singleUnit(t) ?? "");
  }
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
  function place(t: Task, start: number, n: number, complete: boolean) {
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
  const active = new Map(bookings);
  const held = new Set<number>();
  const due = new Map<number, string>();
  const validTicks = new Set(ticks);
  for (const [course, booking] of bookings) {
    if (booking.start + booking.length * STEP > (deadlines.get(course) ?? -Infinity)) return;
    due.set(booking.start, course);
    for (let j = 0; j < booking.length; j++) {
      const t = booking.start + j * STEP;
      if (held.has(t) || !validTicks.has(t)) return;
      held.add(t);
    }
  }
  for (let i = 0; i < ticks.length;) {
    const now = ticks[i]!;
    const forced = due.get(now);
    let candidates = [...remaining].filter(t => ready(t) && now < deadline(t) &&
      (!forced || t.course_id === forced && t.round_no === 1 && length(t) === bookings.get(forced)!.length) &&
      (!keep || keep.has(t.task_id) || t.round_no === 1 && active.has(t.course_id)));
    if (forced && keep) {
      const prior = candidates.filter(t => keep.has(t.task_id));
      if (prior.length) candidates = prior;
    }
    if (forced && !candidates.length) return;
    if (!queue.length && !candidates.length && !active.size) break;
    const free = ticks.slice(i).filter(t => !held.has(t));
    const needBy = new Map<number, number>();
    for (const t of queue) needBy.set(limit(t), (needBy.get(limit(t)) ?? 0) + demand.get(t.task_id)!);
    let total = 0;
    // A review is safe only if enough unoccupied ten-minute ticks remain before every core deadline.
    const slack = [...needBy.keys()].sort((a,b) => a-b).map(until => {
      total += needBy.get(until)!;
      return { until, room: free.filter(t => t + STEP <= until).length - total };
    });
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
      const starts = forced ? [now] : startsFor(size).filter(at => at + size * STEP <= deadline(t));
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
      const cmp = (a: Candidate,b: Candidate) => wins.get(b)! - wins.get(a)! ||
        priority[courses.get(a.task.course_id)!.priority_level] - priority[courses.get(b.task.course_id)!.priority_level] ||
        (forced ? Math.abs(koreaDay(now)-a.target)-Math.abs(koreaDay(now)-b.target) : b.cost-a.cost) ||
        a.target - b.target;
      contenders.sort((a,b) => cmp(a,b) || deadline(a.task) - deadline(b.task));
      const tied = contenders.filter(c => cmp(c, contenders[0]!) === 0);
      let peers = tied.map(c => c.task);
      // The student's flag breaks only a real tie for scarce review time, before chapter rotation.
      if (reviewNeeded.size && peers.length > 1) {
        const alternatives = forced ? tied.map(c => ({
          ...c, starts: [now, ...startsFor(length(c.task)).filter(at => at + length(c.task) * STEP <= deadline(c.task))],
        })) : tied;
        if (matching(alternatives) < peers.length) {
          const flagged = peers.filter(t => t.round_no === 1 && reviewNeeded.has(singleUnit(t) ?? ""));
          if (flagged.length) peers = flagged;
        }
      }
      const chosen = peers.length > 1 ? peers[nextReview(input, peers, blocks, now, learned)]! : peers[0]!;
      const size = length(chosen);
      place(chosen, now, size, true);
      remaining.delete(chosen);
      if (chosen.round_no === 1) {
        const booked = active.get(chosen.course_id);
        if (booked) {
          active.delete(chosen.course_id); due.delete(booked.start);
          for (let j=0; j<booked.length; j++) held.delete(booked.start+j*STEP);
        }
      }
      i += size;
      continue;
    }
    const t = queue.find(t => now + STEP <= limit(t) && ready(t));
    if (t) {
      const left = demand.get(t.task_id)! - 1;
      place(t, now, 1, left === 0);
      demand.set(t.task_id, left);
      if (!left) queue.splice(queue.indexOf(t), 1);
    }
    i++;
  }
  if (queue.length || [...bookings.keys()].some(c => !reviews.some(t => t.course_id === c && t.round_no === 1 && !remaining.has(t)))) return;
  return { blocks, unplaced: input.tasks.filter(t => t.remaining_percent > 0 && !done.has(t.task_id)).map(t => ({
    task_id: t.task_id, reason: ready(t) ? "NO_CAPACITY" : "PREREQUISITE",
  })) };
}
