import type { Course, Task } from "@swan/contracts";
import type { ScheduleInput, ScheduleResult } from "./index";
import { completionTimes, koreaDay, reviewTargetDay } from "./review-target";
import { reservationDraft, studyTicks, type Reservation } from "./reservation-grid";

type SchedulePass = (order?: ReadonlyMap<string, number>) => ScheduleResult;
const first = (t: Task) => t.activity === "REVIEW" && t.round_no === 1;
const phase = (t: Task) => t.activity === "LEARN" ? 0 : t.activity === "RECALL" ? 1 : 2;
const importance = { HIGH: 0, NORMAL: 1, LOW: 2 };
const step = 10 * 60_000;
const placed = (p: ScheduleResult) => new Set(p.blocks.map(b => b.task_id));

/** Compare only schedules that preserve the incumbent core and already secured HIGH courses. */
export function reserveFirstReviews(input: ScheduleInput, allocate: SchedulePass,
  finishOrdinary: (plan: ScheduleResult) => ScheduleResult = plan => plan): ScheduleResult {
  const initial = allocate();
  const courses = new Map(input.courses.map(c => [c.course_id, c]));
  const tasks = new Map(input.tasks.map(t => [t.task_id, t]));
  const pending = input.tasks.filter(t => t.remaining_percent > 0);
  const highs = input.courses.filter(c => c.priority_level === "HIGH" && pending.some(t => t.course_id === c.course_id && first(t)))
    .sort((a,b) => a.exam_date.localeCompare(b.exam_date) || a.course_id.localeCompare(b.course_id));
  if (initial.conflict) return finishOrdinary(initial);
  const finished = new Set(input.tasks.filter(t => first(t) && t.remaining_percent === 0).map(t => t.course_id));
  const core = pending.filter(t => t.tier === "CORE");
  const baselineIds = placed(initial);
  const byDeadline = (a: Task, b: Task) => {
    const ca = courses.get(a.course_id), cb = courses.get(b.course_id);
    return (ca?.exam_date ?? "").localeCompare(cb?.exam_date ?? "") ||
      importance[ca?.priority_level ?? "NORMAL"] - importance[cb?.priority_level ?? "NORMAL"] || phase(a) - phase(b);
  };
  // The normal allocator establishes exactly which core tasks are feasible before a reservation is attempted.
  const coreFirst = [...pending].sort((a,b) => Number(b.tier === "CORE") - Number(a.tier === "CORE") || byDeadline(a,b));
  const witness = core.every(t => baselineIds.has(t.task_id)) ? initial : allocate(new Map(coreFirst.map((t,i) => [t.task_id,i])));
  const protectedCore = placed(witness);
  const gainedCore = core.some(t => !baselineIds.has(t.task_id) && protectedCore.has(t.task_id));
  const lostCore = core.some(t => baselineIds.has(t.task_id) && !protectedCore.has(t.task_id));
  const base = gainedCore && !lostCore ? witness : initial;
  // Linked course and positive estimate data are required to reason about real deadlines and tick demand.
  if (highs.every(c => finished.has(c.course_id)) || input.courses.some(c => !Number.isFinite(Date.parse(c.exam_date + "T00:00:00+09:00"))) || pending.some(t =>
    !courses.has(t.course_id) || !Number.isFinite(input.estimatedMinutes[t.task_id] ?? 60) ||
    (input.estimatedMinutes[t.task_id] ?? 60) <= 0)) return finishOrdinary(base);
  const inBase = placed(base);
  const protectedTasks = coreFirst.filter(t => (t.tier === "CORE" || t.activity !== "REVIEW") && inBase.has(t.task_id));
  function coverage(ids: Set<string>) {
    const result = new Set(finished);
    for (const id of ids) {
      const t = tasks.get(id)!;
      if (first(t) && courses.get(t.course_id)?.priority_level === "HIGH") result.add(t.course_id);
    }
    return result;
  }
  const existing = coverage(baselineIds);
  const containsAll = (actual: Set<string>, wanted: Set<string>) => [...wanted].every(c => actual.has(c));
  if (highs.every(c => coverage(inBase).has(c.course_id)) && containsAll(coverage(inBase), existing)) return finishOrdinary(base);
  const lastCutoff = input.courses.reduce((last, c) => Math.max(last, Date.parse(c.exam_date + "T00:00:00+09:00")), -Infinity);
  const ticks = studyTicks(input.windows, lastCutoff);
  let best = base;
  let ordinary = true;
  let bookings = new Map<string, Reservation>();
  const draft = reservationDraft(input, ticks, protectedTasks, bookings);
  const coverageBefore = coverage(inBase);
  if (draft) {
    const draftCoverage = coverage(placed(draft));
    if (containsAll(draftCoverage, existing) && (base !== initial || containsAll(draftCoverage, coverageBefore))) {
      best = draft;
      ordinary = false;
    }
  }
  for (const course of highs) {
    const current = placed(best);
    const covered = coverage(current);
    if (covered.has(course.course_id)) continue;
    const reviews = new Set([...current].filter(id => tasks.get(id)!.activity === "REVIEW"));
    const candidates = pending.filter(t => t.course_id === course.course_id && first(t));
    const sizes = new Set(candidates.map(t => Math.ceil((input.estimatedMinutes[t.task_id] ?? 60)/10)));
    const cutoff = Date.parse(course.exam_date + "T00:00:00+09:00");
    let score: number[] | undefined;
    let chosen: Map<string, Reservation> | undefined;
    function consider(trial: ScheduleResult, start: number, booking: Map<string, Reservation>, split = false) {
      const ids = placed(trial), next = coverage(ids);
      if (protectedTasks.some(t => !ids.has(t.task_id)) || !next.has(course.course_id) || [...covered].some(id => !next.has(id))) return;
      const lost = [...reviews].map(id => tasks.get(id)!).filter(t => !ids.has(t.task_id));
      const priorityLoss = (p: Course["priority_level"]) => lost.filter(t => courses.get(t.course_id)!.priority_level === p).length;
      const ends = completionTimes(input.tasks, input.completedTaskEnds, trial.blocks);
      let count = 0, targetError = Infinity, totalError = 0;
      for (const b of trial.blocks) {
        const t = tasks.get(b.task_id)!;
        if (b.split_index || t.activity !== "REVIEW") continue;
        count++;
        const goal = reviewTargetDay(t, input.tasks, ends, courses.get(t.course_id)!.exam_date);
        const deviation = goal === undefined ? 0 : Math.abs(koreaDay(Date.parse(b.start)) - goal);
        if (first(t) && t.course_id === course.course_id && targetError === Infinity) targetError = deviation;
        totalError += deviation;
      }
      const rank = [-next.size, -count, priorityLoss("HIGH"), lost.length, priorityLoss("NORMAL"), targetError, totalError, start];
      const diff = score ? rank.findIndex((n,k) => n !== score![k]) : 0;
      if (!score || (diff >= 0 && rank[diff]! < score[diff]!)) {
        best = trial;
        ordinary = split;
        score = rank;
        chosen = booking;
      }
    }
    const anchored = new Map(bookings);
    for (const b of best.blocks) {
      const task = tasks.get(b.task_id)!;
      if (first(task) && covered.has(task.course_id) && !finished.has(task.course_id) && !anchored.has(task.course_id)) {
        anchored.set(task.course_id, { start: Date.parse(b.start), length: Math.ceil((input.estimatedMinutes[task.task_id] ?? 60)/10) });
      }
    }
    const protectedBookings = anchored.size > bookings.size ? [bookings, anchored] : [bookings];
    const prereqTicks = protectedTasks.filter(t => t.course_id === course.course_id && t.round_no === 1 && t.activity !== "REVIEW")
      .reduce((sum, t) => sum + Math.ceil((input.estimatedMinutes[t.task_id] ?? 60) / 10), 0);
    for (const anchors of protectedBookings) for (const size of sizes) {
      for (let i = prereqTicks; i + size <= ticks.length; i++) {
        const start = ticks[i]!;
        if (start + size * step > cutoff) break;
        if (ticks[i+size-1] !== start+(size-1)*step) continue;
        const booking = new Map(anchors).set(course.course_id, { start, length: size });
        for (const keep of [reviews, undefined]) {
          const trial = reservationDraft(input, ticks, protectedTasks, booking, keep);
          if (!trial) continue;
          consider(trial, start, booking);
        }
      }
    }
    // A long review or a fragmented calendar can require splits. Let the regular allocator verify each full plan.
    if (!chosen) {
      const seed = [...new Set([...current, ...coreFirst.map(t => t.task_id)])];
      const prereqs = coreFirst.filter(t => t.course_id === course.course_id && t.round_no === 1 && t.activity !== "REVIEW");
      for (const candidate of candidates) {
        const bundle = [...prereqs.map(t => t.task_id), candidate.task_id];
        const moved = new Set(bundle), rest = seed.filter(id => !moved.has(id));
        for (let at = 0; at <= rest.length; at++) {
          const order = [...rest.slice(0, at), ...bundle, ...rest.slice(at)];
          const trial = allocate(new Map(order.map((id, i) => [id, i])));
          const firstBlock = trial.blocks.find(b => b.task_id === candidate.task_id);
          if (firstBlock) consider(trial, Date.parse(firstBlock.start), bookings, true);
        }
      }
    }
    if (chosen) bookings = chosen;
  }
  const kept = coverage(placed(best));
  const previouslySecured = new Set([...existing, ...coverage(inBase)]);
  if (!containsAll(kept, previouslySecured)) return finishOrdinary(containsAll(coverage(inBase), existing) ? base : initial);
  if (kept.size <= coverageBefore.size && containsAll(coverageBefore, existing)) return finishOrdinary(base);
  if (!ordinary) return best;
  const spaced = finishOrdinary(best);
  const ids = placed(spaced);
  return containsAll(coverage(ids), kept) && protectedTasks.every(t => ids.has(t.task_id)) ? spaced : best;
}
