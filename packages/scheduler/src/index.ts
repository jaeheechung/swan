/** 규칙 기반 최초 배치·재계획 엔진 (§4.3, §4.5, §9). */
import type { Course, StudyUnit, Task } from "@swan/contracts";
import { resolveCoreConflicts } from "./core-conflicts";
import type { WorkMeter } from "./budget";
import { subtractBusyWindows, type TimeWindow } from "./availability-intervals";
import { examDayPeriods } from "./exam-day";
import { reserveReviewRounds } from "./first-review";
import { nextReview, preservesCoverage } from "./interleaving";
import { missingFirstReviewIds, reviewAnchor, singleUnit } from "./review-target";
import { spaceReviews } from "./review-spacing";
import { dailyPace, paceDay } from "./daily-pace";
import { levelFinalReviews } from "./review-leveling";
import { effectiveAvailability, type AvailabilityChanges, type AvailabilityWindow } from "./dated-availability";
import { MAX_BLOCK_MINUTES, STEP, instant, isoOf, relevantStudyBlocks, StudyTimeline, type PreservedStudyBlock } from "./study-limits";

export type { AvailabilityWindow, WeeklyAvailability } from "./dated-availability";
export { listAvailableWindows } from "./dated-availability";
export { MAX_BLOCK_MINUTES };

/** 시각별 배정 (Data §9 참고안). 원본 Task와 구별되는 배정 단위 */
export interface ScheduleBlock {
  task_id: string;
  start: string;
  end: string;
  /** 한 Task가 여러 배정으로 나뉠 때의 순번 (회독 차수와 다름) */
  split_index: number;
}

export interface ScheduleInput extends AvailabilityChanges {
  now: string;
  courses: Course[];
  /** 과목별로 확인된 시험 종료 시각(시간대 포함 ISO 8601). */
  examEndByCourseId?: Readonly<Record<string, string>>;
  tasks: Task[];
  units?: StudyUnit[];
  /** 첫 학습부터 1차 복습까지 받은 중단원별 체크. 1차 완료 후에도 2차에서 사용한다. */
  reviewNeededUnitIds?: string[];
  /** task_id → 잔여 예상시간(분). 예상시간 보정(F08)은 별도 모듈 */
  estimatedMinutes: Record<string, number>;
  /** 실제 학습 완료가 확인된 unit_id (선행학습 판단용) */
  completedUnitIds: string[];
  inProgressTasks?: Task[];
  /** 재계획 뒤에도 시간표에 남는 과목별 학습 구간. */
  preservedStudyBlocks?: PreservedStudyBlock[];
  completedTaskEnds?: Record<string, string>;
  windows: AvailabilityWindow[];
}

export interface SchedulePlan {
  blocks: ScheduleBlock[];
  /** 기한·가용시간 내 배치하지 못한 task_id → F10 보류 후보 */
  unplaced: { task_id: string; reason: "NO_CAPACITY" | "PREREQUISITE" }[];
}

export interface ScheduleResult extends SchedulePlan {
  /** 우선조건까지 같은 두 핵심 과업의 배정·보류를 서로 바꿀 수 있을 때만 제공한다. */
  conflict?: { taskIds: [string, string]; options: [SchedulePlan, SchedulePlan] };
}

const PRIORITY_WEIGHT = { HIGH: 0, NORMAL: 1, LOW: 2 } as const; // 구현 가정
const ACTIVITY_ORDER = { LEARN: 0, RECALL: 1, REVIEW: 2 } as const; // 학습 → 인출 선행관계

function courseStage(task: Task): number {
  if (task.round_no === 1 && task.activity === "LEARN") return 0;
  if (task.activity === "RECALL" && task.round_no === 1) return 1;
  return 2;
}

/**
 * #271 한 번의 schedule 호출에서 배정 엔진(allocateInOrder)을 몇 번 돌렸는지. 회귀 테스트·측정용이며 결과에는 영향이 없다.
 * - allocations: 모든 과업을 처음부터 다시 배치한 횟수 (핵심 교환 시도·복습 자리 예약 탐색 등, 비싼 호출)
 * - reviewFits: 복습 하나를 고정된 시간표 사이에 끼워 본 횟수 (복습 간격·자리 다툼·고른 분배, 싼 호출)
 */
export interface ScheduleStats {
  allocations: number;
  reviewFits: number;
  /** 배정 엔진이 한 일의 양 (budget.ts WorkMeter) */
  work?: number;
}

export function schedule(input: ScheduleInput, stats: ScheduleStats = { allocations: 0, reviewFits: 0 }): ScheduleResult {
  const meter: WorkMeter = { used: 0 };
  const allocateInOrder = (input: ScheduleInput, order?: ReadonlyMap<string, number>, promote?: string, defer?: string,
    rotate = false, pace?: Pace) => {
    stats.allocations++;
    const result = allocateAll(input, order, promote, defer, rotate, pace, meter);
    stats.work = meter.used;
    return result;
  };
  const fitOne = (single: ScheduleInput) => {
    stats.reviewFits++;
    const result = allocateAll(single, undefined, undefined, undefined, false, undefined, meter);
    stats.work = meter.used;
    return result;
  };
  const now = Date.parse(input.now);
  const preservedStudyBlocks = relevantStudyBlocks(input.preservedStudyBlocks, now);
  const spans = effectiveAvailability({ ...input, busy: [...(input.busy ?? []), ...preservedStudyBlocks] }, now);
  const exams = examDayPeriods(input.courses, input.examEndByCourseId);
  const windows: TimeWindow[] = [];
  for (const span of subtractBusyWindows(spans, [...exams.values()])) {
    const last = windows.at(-1);
    if (last?.end === span.start) last.end = span.end;
    else windows.push(span);
  }
  const blocked = missingFirstReviewIds(input.tasks, input.completedTaskEnds);
  const locked = input.inProgressTasks ?? [];
  for (const t of input.tasks) {
    if (t.activity === "REVIEW" && t.round_no === 2 && t.remaining_percent > 0 &&
        locked.some(p => p.remaining_percent > 0 && p.course_id === t.course_id && p.activity === "REVIEW" &&
          p.round_no === 1 && singleUnit(p) === singleUnit(t))) blocked.add(t.task_id);
  }
  const prepared = { ...input, preservedStudyBlocks, tasks: input.tasks.filter(t => !blocked.has(t.task_id)), windows: windows.map(w => ({
    start: new Date(w.start).toISOString(), end: new Date(w.end).toISOString(),
  })) };
  const run = (pace?: Pace): ScheduleResult => {
    if (pace !== undefined) {
      // 상한을 둔 첫 배치에서 이미 보류가 생기면 이 시도는 버려지므로 더 계산하지 않는다.
      const probe = allocateInOrder(prepared, undefined, undefined, undefined, false, pace);
      if (probe.unplaced.length) return probe;
    }
    const base = resolveCoreConflicts(prepared, (promote, defer) => {
      const normal = allocateInOrder(prepared, undefined, promote, defer, false, pace);
      if (!prepared.units?.length) return normal;
      const rotated = allocateInOrder(prepared, undefined, promote, defer, true, pace);
      return preservesCoverage(prepared.tasks, normal.blocks, rotated.blocks) ? rotated : normal;
    }, meter);
    const finish = (plan: SchedulePlan) => {
      const result = reserveReviewRounds(
        prepared,
        order => order ? allocateInOrder(prepared, order, undefined, undefined, false, pace) : plan,
        ordinary => spaceReviews(prepared, ordinary, fitOne, meter),
        pace === undefined,
        meter,
      );
      // 마지막 차수 고르기는 하루 상한과 따로 켠다 — 학습·기출이 모두 끝나 상한이 없는 재계획에도 적용한다.
      // 구현 가정: 고른 분배는 보류가 없을 때만 쓴다(배정 수를 줄이지 않는다).
      const leveled = result.unplaced.length ? result : levelFinalReviews(prepared, result, fitOne, meter);
      return { ...leveled, unplaced: [...leveled.unplaced, ...[...blocked].map(task_id => ({ task_id, reason: "PREREQUISITE" as const }))] };
    };
    if (!base.conflict) return finish(base);
    const [left, right] = base.conflict.options.map(finish) as [SchedulePlan, SchedulePlan];
    const [a, b] = base.conflict.taskIds;
    const has = (plan: SchedulePlan, id: string) => plan.blocks.some(block => block.task_id === id);
    if (has(left, a) && !has(left, b) && has(right, b) && !has(right, a))
      return { ...left, conflict: { taskIds: [a, b], options: [left, right] } };
    return left;
  };
  // #230 여유가 있으면 학습·기출을 하루 상한(dailyPace)까지만 시작해 날짜별로 고르게 둔다.
  // 구현 가정: 상한은 "모든 과업을 배정할 수 있을 때"만 쓴다. 상한을 둔 계획에 보류가 하나라도 생기면
  // (선행 1차가 없어 처음부터 보류한 2차 제외) 상한 없는 기존 배치를 그대로 쓴다 — 고른 분배가 배정 수를 줄이지 않는다.
  const deadlines = new Map(input.courses.map(c => [c.course_id, Date.parse(c.exam_date + "T00:00:00+09:00")]));
  const pace = dailyPace(windows, prepared.tasks, input.estimatedMinutes, id => deadlines.get(id) ?? Infinity);
  // 먼저 학습·기출을 복습보다 앞에 두고, 시험이 이른 과목의 복습이 밀려 보류가 생기면 시험일 순서 그대로 다시 시도한다.
  if (pace !== undefined) for (const learningFirst of [true, false]) {
    const paced = run({ minutes: pace, learningFirst });
    if (paced.unplaced.every(h => blocked.has(h.task_id))) return paced;
  }
  return run();
}

/** #230 하루 학습·기출 상한(분)과, 상한 안에서 학습·기출을 복습보다 먼저 둘지. */
interface Pace { minutes: number; learningFirst: boolean }

function allocateAll(input: ScheduleInput, order?: ReadonlyMap<string, number>, promote?: string, defer?: string, rotate = false,
  pace?: Pace, meter?: WorkMeter): ScheduleResult {
  // #271 이 배치에서 한 일의 양(과업을 살펴본 횟수 등). 시간 대신 쓰는 결정적인 비용 척도다.
  let work = 0;
  const windows = input.windows.map(w => ({ start: instant(w.start), end: instant(w.end) }));
  const courseById = new Map(input.courses.map(c => [c.course_id, c]));

  // 배정할 수 없었던 핵심 과업을 같은 자리의 다른 후보보다 먼저 시도한다.
  // 선행 학습과 같은 과목 내 활동 순서는 원래 비교 규칙으로 처리한다.
  const sorted = input.tasks
    .filter((t) => t.remaining_percent > 0)
    .sort((a, b) => {
      if (order) {
        const rank = (order.get(a.task_id) ?? Infinity) - (order.get(b.task_id) ?? Infinity);
        if (rank) return rank;
      }
      const ca = courseById.get(a.course_id);
      const cb = courseById.get(b.course_id);
      return (
        (ca?.exam_date ?? "").localeCompare(cb?.exam_date ?? "") ||
        PRIORITY_WEIGHT[ca?.priority_level ?? "NORMAL"] - PRIORITY_WEIGHT[cb?.priority_level ?? "NORMAL"] ||
        courseStage(a) - courseStage(b) ||
        (a.tier === b.tier ? 0 : a.tier === "CORE" ? -1 : 1) ||
        a.round_no - b.round_no ||
        ACTIVITY_ORDER[a.activity] - ACTIVITY_ORDER[b.activity]
      );
    });

  const earlier = sorted.findIndex(t => t.task_id === defer);
  const later = sorted.findIndex(t => t.task_id === promote);
  if (earlier >= 0 && later > earlier) sorted.splice(earlier, 0, sorted.splice(later, 1)[0]!);

  const tasksById = new Map([...input.tasks, ...(input.inProgressTasks ?? [])].map(t => [t.task_id, t]));
  const prerequisites = new Map(sorted.map(task => {
    const anchor = task.activity === "REVIEW" ? reviewAnchor(task, input.tasks) : undefined;
    const unit = task.activity === "REVIEW" && singleUnit(task);
    const required = [...tasksById.values()].filter(other => other.course_id === task.course_id && (
      (task.activity !== "LEARN" && courseStage(other) === 0) ||
      (task.activity === "REVIEW" && courseStage(other) === 1) ||
      (unit && other.activity === "REVIEW" && other.round_no < task.round_no && singleUnit(other) === unit)));
    const ids = required.map(t => t.task_id);
    if (anchor && tasksById.has(anchor)) ids.push(anchor);
    return [task.task_id, ids];
  }));
  const deadlines = new Map(input.courses.map(c => [c.course_id, Date.parse(c.exam_date + "T00:00:00+09:00")]));
  const deadline = (task: Task) => deadlines.get(task.course_id) ?? Infinity;
  // A task can be interrupted by a course switch. If it cannot finish, release all its
  // provisional pieces and retry the remaining tasks on the original calendar.
  const noCapacity = new Set<string>();
  const positions = new Map(sorted.map((t, i) => [t, i]));
  const prerequisiteLists = sorted.map(t => prerequisites.get(t.task_id)!);
  for (;;) {
    const pending = sorted.filter(t => !noCapacity.has(t.task_id));
    work += sorted.length + (input.preservedStudyBlocks?.length ?? 0);
    const finished = new Set([...tasksById.values()].filter(t => t.remaining_percent === 0).map(t => t.task_id));
    const learned = new Set(input.completedUnitIds);
    // #271 learned·finished는 한 번의 배치 안에서 늘기만 하므로, 과업마다 이미 확인한 선행조건 위치부터 이어서 본다.
    // (매 자리마다 처음부터 다시 훑던 것과 결과는 같다.)
    const unitsChecked = new Int32Array(sorted.length), prerequisitesChecked = new Int32Array(sorted.length);
    const isReady = new Uint8Array(sorted.length);
    const ready = (t: Task) => {
      const i = positions.get(t)!;
      if (isReady[i]) return true;
      const units = t.required_unit_ids, required = prerequisiteLists[i]!;
      let unit = unitsChecked[i]!, prerequisite = prerequisitesChecked[i]!;
      while (unit < units.length && learned.has(units[unit]!)) unit++;
      if (unit === units.length) while (prerequisite < required.length && finished.has(required[prerequisite]!)) prerequisite++;
      unitsChecked[i] = unit;
      prerequisitesChecked[i] = prerequisite;
      return !!(isReady[i] = Number(unit === units.length && prerequisite === required.length));
    };
    const remaining = new Map(pending.map(t => [t.task_id,
      Math.ceil((input.estimatedMinutes[t.task_id] ?? MAX_BLOCK_MINUTES) / 10) * STEP]));
    const timeline = new StudyTimeline(input.preservedStudyBlocks);
    const blocks: ScheduleBlock[] = [];
    const splits = new Map<string, number>();
    // #230 학습일별로 배정한 학습·기출 분. 상한은 새 과업의 시작만 막고, 이미 시작한 과업의 나머지 조각은 잇는다.
    const started = new Map<number, number>();
    const capped = (t: Task, at: number) => pace !== undefined && t.activity !== "REVIEW" && !splits.has(t.task_id) &&
      (started.get(paceDay(at)) ?? 0) >= pace.minutes;
    for (const window of windows) {
      let at = window.start;
      while (at + STEP <= window.end && pending.length) {
        timeline.advance(at);
        // #271 같은 자리에서 남은 용량은 과목(과 그 마감)에만 달려 있어 과목별로 한 번만 계산한다.
        const rooms = new Map<string, number>();
        const room = (t: Task) => {
          let value = rooms.get(t.course_id);
          if (value === undefined) rooms.set(t.course_id, value = timeline.capacity(t.course_id, at, Math.min(window.end, deadline(t)) - at));
          return value;
        };
        // 용량(과목별로 한 번)을 먼저 본다 — 마감이 지난 과목의 과업은 선행조건을 확인할 필요가 없다. 순서만 바뀌고 결과는 같다.
        const accepts = (t: Task) => room(t) >= STEP && ready(t) && !capped(t, at);
        // 상한 안에서는 학습·기출이 먼저다. 복습은 남는 자리에서 임시로 잡고 spaceReviews가 목표일로 옮긴다.
        // #271 후보 전체가 아니라 실제로 쓰는 앞부분만 만든다: 첫 후보, 그리고 교차 순서(nextReview)가 보는
        // "첫 후보와 같은 과목·등급의 복습이 이어지는 구간"까지. 전체 목록의 앞부분과 같아 결과는 같다.
        const eligible: Task[] = [];
        const collect = (wanted: (t: Task) => boolean) => {
          for (const t of pending) {
            work++;
            if (!wanted(t) || !accepts(t)) continue;
            const base = eligible[0];
            if (base && !(rotate && base.activity === "REVIEW" && !splits.has(base.task_id) &&
              t.activity === "REVIEW" && t.course_id === base.course_id && t.tier === base.tier)) return;
            eligible.push(t);
          }
        };
        if (pace?.learningFirst) {
          collect(t => t.activity !== "REVIEW");
          if (!eligible.length) collect(t => t.activity === "REVIEW");
        } else collect(() => true);
        if (!eligible.length) {
          at = timeline.nextOpportunity(at, window.end);
          continue;
        }
        const next = rotate && !splits.has(eligible[0]!.task_id)
          ? (work += blocks.length, nextReview(input, eligible, blocks, at, learned)) : 0;
        const task = eligible[next]!;
        const id = task.task_id;
        const left = remaining.get(id)!;
        let duration = Math.min(left, room(task));
        // A switch can itself be split. Leave the earlier exam its last usable study time.
        if (duration > STEP && task !== pending[0]) {
          work += pending.length;
          const urgent = pending.find(t => deadline(t) >= at + STEP &&
            deadline(t) < deadline(task) && room(t) < STEP && ready(t));
          if (urgent) {
            const due = deadline(urgent);
            const available = windows.reduce((sum, w) => sum + Math.max(0, Math.min(w.end, due) - Math.max(w.start, at)), 0);
            const demand = pending.reduce((sum, t) => sum + (deadline(t) <= due ? remaining.get(t.task_id)! : 0), duration);
            const rests = Math.floor((demand - STEP) / (MAX_BLOCK_MINUTES * 60_000)) * STEP;
            if (available < demand + rests) duration = STEP;
          }
        }
        if (!(duration > 0)) {
          pending.splice(pending.indexOf(task), 1);
          finished.add(id);
          continue;
        }
        const end = at + duration, split = splits.get(id) ?? 0;
        blocks.push({ task_id: id, start: isoOf(at), end: isoOf(end), split_index: split });
        timeline.place(task.course_id, at, duration);
        if (task.activity !== "REVIEW") started.set(paceDay(at), (started.get(paceDay(at)) ?? 0) + duration / 60_000);
        splits.set(id, split + 1);
        remaining.set(id, left - duration);
        at = end;
        if (left === duration) {
          pending.splice(pending.indexOf(task), 1);
          finished.add(id);
          if (task.activity === "LEARN")
            for (const item of task.items) if (item.scope_ref.kind === "UNIT") learned.add(item.scope_ref.id);
        } else if (next > 0) {
          // Once a review wins a tie, keep its position until complete (unless capped).
          pending.splice(pending.indexOf(task), 1);
          pending.unshift(task);
        }
      }
      if (!pending.length) break;
    }
    const partial = [...pending].reverse().find(t => splits.has(t.task_id));
    if (partial) {
      noCapacity.add(partial.task_id);
      continue;
    }
    if (meter) meter.used += work;
    return { blocks, unplaced: sorted.filter(t => !finished.has(t.task_id))
      .map(t => ({ task_id: t.task_id, reason: ready(t) ? "NO_CAPACITY" : "PREREQUISITE" })) };
  }
}
