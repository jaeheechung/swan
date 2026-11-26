import type { Task } from "@swan/contracts";
import type { ScheduleInput, ScheduleResult } from "./index";
import { completionTimes, koreaDay, reviewTargetDay } from "./review-target";

type SchedulePass = (order?: ReadonlyMap<string, number>) => ScheduleResult;
const first = (t: Task) => t.activity === "REVIEW" && t.round_no === 1;
const phase = (t: Task) => t.activity === "LEARN" ? 0 : t.activity === "RECALL" ? 1 : 2;
const ranking = (ids: string[]) => new Map(ids.map((id, i) => [id, i]));
const placedIds = (p: ScheduleResult) => new Set(p.blocks.map(b => b.task_id));
const better = (a: number[], b: number[]) => {
  const i = a.findIndex((value, index) => value !== b[index]);
  return i >= 0 && a[i]! < b[i]!;
};

/** 한 후보의 첫 복습과 선행 과업 묶음을 앞당겨 보고 배정 전체가 유효한 안끼리 비교한다. */
export function reserveFirstReviews(input: ScheduleInput, allocate: SchedulePass): ScheduleResult {
  let best = allocate();
  const courses = new Map(input.courses.map(c => [c.course_id, c]));
  const tasks = new Map(input.tasks.map(t => [t.task_id, t]));
  const high = input.courses.filter(c => c.priority_level === "HIGH")
    .sort((a, b) => a.exam_date.localeCompare(b.exam_date) || a.course_id.localeCompare(b.course_id));
  const completed = new Set(input.tasks.filter(t => first(t) && t.remaining_percent === 0).map(t => t.course_id));
  function covered(ids: Set<string>) {
    const result = new Set(completed);
    for (const id of ids) {
      const t = tasks.get(id)!;
      if (first(t) && courses.get(t.course_id)?.priority_level === "HIGH") result.add(t.course_id);
    }
    return result;
  }
  const pending = input.tasks.filter(t => t.remaining_percent > 0);
  const byDeadline = (a: Task, b: Task) =>
    (courses.get(a.course_id)?.exam_date ?? "").localeCompare(courses.get(b.course_id)?.exam_date ?? "") ||
    phase(a) - phase(b) || a.round_no - b.round_no;
  if (!high.some(c => pending.some(t => t.course_id === c.course_id && first(t)))) return best;
  const coreFirst = [...pending].sort((a, b) =>
    Number(b.tier === "CORE") - Number(a.tier === "CORE") || byDeadline(a, b)).map(t => t.task_id);
  const initiallyPlaced = placedIds(best);
  const coreTasks = pending.filter(t => t.tier === "CORE");
  if (coreTasks.some(t => !initiallyPlaced.has(t.task_id))) {
    const witness = allocate(ranking(coreFirst));
    const inWitness = placedIds(witness);
    if (coreTasks.every(t => !initiallyPlaced.has(t.task_id) || inWitness.has(t.task_id)) &&
        coreTasks.some(t => !initiallyPlaced.has(t.task_id) && inWitness.has(t.task_id)) &&
        [...covered(initiallyPlaced)].every(c => covered(inWitness).has(c))) best = witness;
  }
  for (const course of high) {
    const before = placedIds(best);
    const protectedCourses = covered(before);
    if (protectedCourses.has(course.course_id)) continue;
    const candidates = pending.filter(t => t.course_id === course.course_id && first(t));
    if (!candidates.length) continue;
    const protectedCore = [...before].filter(id => tasks.get(id)!.tier === "CORE");
    const oldReviews = [...before].filter(id => tasks.get(id)!.activity === "REVIEW");
    const prerequisites = pending.filter(t => t.course_id === course.course_id && t.round_no === 1 && phase(t) < 2)
      .sort(byDeadline).map(t => t.task_id);
    const original = [...new Set([...before, ...[...pending].sort(byDeadline).map(t => t.task_id)])];
    // 마감이 빠른 핵심부터 두는 순서도 시도하여 여러 과목이 같은 빈 시간을 요구하는 경우를 검사한다.

    let bestScore: number[] | undefined;
    for (const candidate of candidates) {
      const bundle = [...prerequisites, candidate.task_id];
      const moved = new Set(bundle);
      for (const seed of [original, coreFirst]) {
        const rest = seed.filter(id => !moved.has(id));
        for (let at = 0; at <= rest.length; at++) {
          const order = [...rest.slice(0, at), ...bundle, ...rest.slice(at)];
          const trial = allocate(ranking(order));
          const ids = placedIds(trial);
          const coverage = covered(ids);
          if (!ids.has(candidate.task_id) || protectedCore.some(id => !ids.has(id)) ||
              [...protectedCourses].some(c => !coverage.has(c))) continue;
          const ends = completionTimes(input.tasks, input.completedTaskEnds, trial.blocks);
          const starts = new Map<string, number>();
          for (const b of trial.blocks) {
            const time = Date.parse(b.start);
            starts.set(b.task_id, Math.min(starts.get(b.task_id) ?? Infinity, time));
          }
          const start = starts.get(candidate.task_id)!;
          if (prerequisites.some(id => (ends.get(id) ?? Infinity) > start)) continue;
          if ((ends.get(candidate.task_id) ?? Infinity) > Date.parse(course.exam_date + "T00:00:00+09:00")) continue;
          const reviews = [...ids].map(id => tasks.get(id)!).filter(t => t.activity === "REVIEW");
          const lost = oldReviews.filter(id => !ids.has(id));
          const losses = (level: string) => lost.filter(id => courses.get(tasks.get(id)!.course_id)?.priority_level === level).length;
          function error(t: Task) {
            const goal = reviewTargetDay(t, input.tasks, ends, courses.get(t.course_id)!.exam_date);
            return goal === undefined ? 0 : Math.abs(koreaDay(starts.get(t.task_id)!) - goal);
          }
          const score = [-coreTasks.filter(t => ids.has(t.task_id)).length, -coverage.size, -reviews.length, losses("HIGH"), lost.length,
            losses("NORMAL"), error(candidate), reviews.reduce((n, t) => n + error(t), 0), start];
          if (!bestScore || better(score, bestScore)) { best = trial; bestScore = score; }
        }
      }
    }
  }
  return best;
}
