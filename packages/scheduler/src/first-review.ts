import type { Course, Task } from "@swan/contracts";
import type { ScheduleInput, ScheduleResult } from "./index";
import { completionTimes, koreaDay, reviewTargetDay, singleUnit } from "./review-target";
import { reservationDraft, studyTicks } from "./reservation-grid";
import { searchBudget, type WorkMeter } from "./budget";

type SchedulePass = (order?: ReadonlyMap<string, number>) => ScheduleResult;

/**
 * #271 과목별 복습 자리 예약 조합을 확인하려고 배정 엔진 전체를 다시 돌리는 횟수 상한.
 * 구현 가정: 시간이 아니라 횟수(와 budget.ts의 일의 양)로 잘라 같은 입력이면 같은 결과다. 상한에 닿으면 그때까지 실행 가능하다고
 * 확인한 조합 중에서 고른다.
 * 이슈 표의 입력에서는 많아야 약 200번 확인한다(5과목 × 15단원, 매일 19–22시).
 */
export const MAX_RESERVATION_TRIALS = 256;
const levels = ["HIGH", "NORMAL", "LOW"] as const;
const importance = (course: Course) => levels.indexOf(course.priority_level);
const phase = (task: Task) => task.activity === "LEARN" ? 0 : task.activity === "RECALL" ? 1 : 2;
const idsOf = (plan: ScheduleResult) => new Set(plan.blocks.map(block => block.task_id));

function compare(left: number[], right: number[]) {
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return left[i]! - right[i]!;
  return 0;
}

/** Reserve course coverage first, then choose which of the remaining reviews to place. */
export function reserveReviewRounds(input: ScheduleInput, allocate: SchedulePass,
  space: (plan: ScheduleResult) => ScheduleResult, searchReservations = true, meter?: WorkMeter): ScheduleResult {
  const initial = allocate();
  const courses = new Map(input.courses.map(c => [c.course_id, c]));
  const pending = input.tasks.filter(t => t.remaining_percent > 0);
  const reviews = pending.filter(t => t.activity === "REVIEW");
  if (!reviews.length || pending.some(t => !courses.has(t.course_id) ||
    !Number.isFinite(input.estimatedMinutes[t.task_id] ?? 60) || (input.estimatedMinutes[t.task_id] ?? 60) <= 0)) return space(initial);

  const done = input.tasks.filter(t => t.activity === "REVIEW" && t.remaining_percent === 0);
  const flagged = new Set(input.reviewNeededUnitIds ?? []);
  const marked = (t: Task) => flagged.has(singleUnit(t) ?? "");
  const byDeadline = (a: Task, b: Task) => {
    const ca = courses.get(a.course_id)!, cb = courses.get(b.course_id)!;
    return ca.exam_date.localeCompare(cb.exam_date) || importance(ca) - importance(cb) ||
      phase(a) - phase(b) || a.round_no - b.round_no;
  };
  const ends = completionTimes(input.tasks, input.completedTaskEnds, initial.blocks);
  const target = new Map(reviews.map(t => [t.task_id, reviewTargetDay(t, input.tasks, ends, courses.get(t.course_id)!.exam_date) ?? Infinity]));
  const extras = [...reviews].sort((a, b) =>
    Number(b.round_no === 2 && marked(b)) - Number(a.round_no === 2 && marked(a)) ||
    importance(courses.get(a.course_id)!) - importance(courses.get(b.course_id)!) ||
    a.round_no - b.round_no || target.get(a.task_id)! - target.get(b.task_id)! || byDeadline(a, b));
  function withReservations(reserved: Task[]) {
    const order = [...new Set([...reserved].sort(byDeadline).concat(extras).map(t => t.task_id))];
    return allocate(new Map(order.map((id, i) => [id, i])));
  }
  const core = pending.filter(t => t.tier === "CORE");
  const witness = withReservations(core);
  const initialIds = idsOf(initial), witnessIds = idsOf(witness);
  const base = core.every(t => !initialIds.has(t.task_id) || witnessIds.has(t.task_id)) &&
    core.some(t => !initialIds.has(t.task_id) && witnessIds.has(t.task_id)) ? witness : initial;
  const baseIds = idsOf(base);
  const required = pending.filter(t => (t.tier === "CORE" || t.activity !== "REVIEW") && baseIds.has(t.task_id));
  const requiredIds = new Set(required.map(t => t.task_id));
  const fixed = [...done, ...required.filter(t => t.activity === "REVIEW")];
  const minutes = (t: Task) => 10 * Math.ceil((input.estimatedMinutes[t.task_id] ?? 60) / 10);

  const inputIds = new Set(input.tasks.map(t => t.task_id));
  const earlierCourses = new Set(input.tasks.filter(t => t.activity === "REVIEW" && t.round_no === 2 &&
    t.review_anchor_task_id && !inputIds.has(t.review_anchor_task_id) &&
    Number.isFinite(Date.parse(input.completedTaskEnds?.[t.review_anchor_task_id] ?? ""))).map(t => t.course_id));

  function breadth(selected: Task[]) {
    const count = (round: number, level?: Course["priority_level"], checked = false) => {
      const covered = new Set(round === 1 ? earlierCourses : []);
      for (const task of selected) if (task.round_no === round && (!checked || marked(task))) covered.add(task.course_id);
      return level ? [...covered].filter(id => courses.get(id)?.priority_level === level).length : covered.size;
    };
    return [count(1), count(1, "HIGH"), count(1, "NORMAL"), count(2), count(2, undefined, true),
      count(2, "HIGH"), count(2, "NORMAL")];
  }
  function quality(plan: ScheduleResult) {
    const ids = idsOf(plan);
    const placed = reviews.filter(t => ids.has(t.task_id));
    const actualEnds = completionTimes(input.tasks, input.completedTaskEnds, plan.blocks);
    const starts = new Map(plan.blocks.filter(b => !b.split_index).map(b => [b.task_id, koreaDay(Date.parse(b.start))]));
    let error = 0, knownTargets = 0;
    for (const t of placed) {
      const goal = reviewTargetDay(t, input.tasks, actualEnds, courses.get(t.course_id)!.exam_date);
      if (goal !== undefined) {
        knownTargets++;
        error += Math.abs(starts.get(t.task_id)! - goal);
      }
    }
    return [...breadth([...done, ...placed]), placed.filter(t => t.round_no === 2 && marked(t)).length,
      ...levels.map(level => placed.filter(t => courses.get(t.course_id)!.priority_level === level).length),
      knownTargets, -error, placed.filter(t => t.round_no === 1 && marked(t)).length];
  }

  let best = space(base);
  let bestScore = quality(best);
  function consider(plan: ScheduleResult | undefined) {
    if (!plan) return;
    const ids = idsOf(plan);
    if (!required.every(t => ids.has(t.task_id))) return;
    const score = quality(plan);
    if (compare(score, bestScore) > 0) { best = plan; bestScore = score; }
  }
  const assigned = idsOf(best);
  // #230 하루 상한을 둔 시도는 보류가 생기면 버려지므로 자리 예약 탐색을 생략한다.
  if (!searchReservations || reviews.every(t => assigned.has(t.task_id))) return best;

  // At each course deadline keep the best feasible portfolio per reservation duration.
  // Earlier courses cannot consume time twice. Durations include every unfinished R1 needed by an R2.
  type Portfolio = { reserved: Task[]; score: number[] };
  let portfolios = new Map<number, Portfolio>([[0, { reserved: [], score: breadth(fixed) }]]);
  let trials = 0;
  const exhausted = searchBudget(meter);
  const byExam = [...input.courses].sort((a,b) => a.exam_date.localeCompare(b.exam_date) || a.course_id.localeCompare(b.course_id));
  for (const course of byExam) {
    const available = extras.filter(t => t.course_id === course.course_id && !requiredIds.has(t.task_id));
    if (!available.length) continue;
    const choices: Task[][] = [];
    for (const t of available) {
      if (t.round_no === 1) choices.push([t]);
      if (t.round_no !== 2) continue;
      const firsts = input.tasks.filter(p => p.course_id === t.course_id && p.activity === "REVIEW" && p.round_no === 1 &&
        (singleUnit(t) ? singleUnit(p) === singleUnit(t) : p.series_id === t.series_id));
      if (!firsts.length && !(t.review_anchor_task_id && input.completedTaskEnds?.[t.review_anchor_task_id])) continue;
      choices.push([...firsts.filter(p => p.remaining_percent > 0 && !requiredIds.has(p.task_id)), t]);
    }
    const next = new Map(portfolios);
    search: for (const [used, prev] of portfolios) for (const choice of choices) {
      const total = used + choice.reduce((sum,t) => sum + minutes(t), 0);
      const reserved = [...prev.reserved, ...choice];
      const score = breadth([...fixed, ...reserved]);
      const incumbent = next.get(total);
      if (incumbent && compare(score, incumbent.score) <= 0) continue;
      // #271 자리 예약 탐색은 복습을 더 넓게 확보하려는 선택 단계다. 예산을 다 쓰면 지금까지 확인한 조합만 쓴다.
      if (trials++ >= MAX_RESERVATION_TRIALS || exhausted()) break search;
      const mandatory = [...required, ...reserved];
      const plan = withReservations(mandatory);
      const ids = idsOf(plan);
      if (mandatory.every(t => ids.has(t.task_id))) next.set(total, { reserved, score });
    }
    portfolios = next;
  }
  const ticks = studyTicks(input.windows, Math.max(...byExam.map(c => Date.parse(c.exam_date + "T00:00:00+09:00"))));
  // Optional reviews can fill spare time before a core deadline on the grid. Also try the
  // regular allocator, which can split a long review across otherwise unusable windows.
  // #271 조합마다 배정 엔진을 한 번 더 돌리므로 같은 크기의 예산을 따로 둔다(탐색 단계와 마찬가지로 선택 단계).
  const considerExhausted = searchBudget(meter);
  for (const { reserved } of portfolios.values()) {
    if (considerExhausted()) break;
    const mandatory = [...required, ...reserved];
    consider(withReservations(mandatory));
    consider(reservationDraft(input, ticks, mandatory, meter));
  }
  const spaced = space(best);
  const spacedIds = idsOf(spaced);
  return required.every(t => spacedIds.has(t.task_id)) && compare(quality(spaced), bestScore) >= 0 ? spaced : best;
}
