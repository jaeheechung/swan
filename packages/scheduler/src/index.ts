/** 규칙 기반 최초 배치·재계획 엔진 (§4.3, §4.5, §9). */
import { resolveCoreConflicts } from "./core-conflicts";
import { subtractBusyWindows, type TimeWindow } from "./availability-intervals";
import { examDayPeriods } from "./exam-day";
import { reserveFirstReviews } from "./first-review";
import type { Course, Task } from "@swan/contracts";
import { effectiveAvailability, type AvailabilityChanges, type AvailabilityWindow } from "./dated-availability";
export type { AvailabilityWindow, WeeklyAvailability } from "./dated-availability";

import { spaceReviews } from "./review-spacing";

export const MAX_BLOCK_MINUTES = 60;
const ALLOCATION_MINUTES = 10;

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
  /** task_id → 잔여 예상시간(분). 예상시간 보정(F08)은 별도 모듈 */
  estimatedMinutes: Record<string, number>;
  /** 실제 학습 완료가 확인된 unit_id (선행학습 판단용) */
  completedUnitIds: string[];
  inProgressTasks?: Task[];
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
const STUDY_BEFORE_BREAK = 60;
const BREAK_MINUTES = 10;

function courseStage(task: Task): number {
  if (task.round_no === 1 && task.activity === "LEARN") return 0;
  if (task.activity === "RECALL" && task.round_no === 1) return 1;
  return 2;
}

export function schedule(input: ScheduleInput): ScheduleResult {
  const spans = effectiveAvailability(input, Date.parse(input.now));
  const exams = examDayPeriods(input.courses, input.examEndByCourseId);
  const windows: TimeWindow[] = [];
  for (const span of subtractBusyWindows(spans, [...exams.values()])) {
    const last = windows.at(-1);
    if (last?.end === span.start) last.end = span.end;
    else windows.push(span);
  }
  const prepared = { ...input, windows: windows.map(w => ({
    start: new Date(w.start).toISOString(), end: new Date(w.end).toISOString(),
  })) };
  const base = resolveCoreConflicts(prepared, (promote, defer) => allocateInOrder(prepared, undefined, promote, defer));
  return reserveFirstReviews(prepared, order => order ? allocateInOrder(prepared, order) : base);
}

function allocateInOrder(input: ScheduleInput, order?: ReadonlyMap<string, number>, promote?: string, defer?: string): ScheduleResult {
  const now = Date.parse(input.now);
  const windows = input.windows.map(w => ({ start: Date.parse(w.start), end: Date.parse(w.end) }));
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

  const pending = sorted;
  const earlier = pending.findIndex(t => t.task_id === defer);
  const later = pending.findIndex(t => t.task_id === promote);
  if (earlier >= 0 && later > earlier) pending.splice(earlier, 0, pending.splice(later, 1)[0]!);

  const unfinishedByCourse = new Map<string, { learning: Set<string>; papers: Set<string> }>();
  for (const task of [...pending, ...(input.inProgressTasks ?? [])]) {
    if (task.remaining_percent === 0) continue;
    const phase = unfinishedByCourse.get(task.course_id) ?? { learning: new Set<string>(), papers: new Set<string>() };
    if (courseStage(task) === 0) phase.learning.add(task.task_id);
    if (courseStage(task) === 1) phase.papers.add(task.task_id);
    unfinishedByCourse.set(task.course_id, phase);
  }

  const learnedUnits = new Set(input.completedUnitIds);
  const scheduledLearnUnits = new Set<string>();
  const blocks: ScheduleBlock[] = [];
  const unplaced: ScheduleResult["unplaced"] = [];
  let wi = 0;
  let cursor = windows[0]?.start ?? now;
  let studySinceBreak = 0;

  while (pending.length) {
    // Cursor may still point at the end of the previous window when the next task is picked.
    const open = windows.slice(wi).find((w) => w.end - Math.max(w.start, cursor) >= 60_000);
    const at = open ? Math.max(open.start, cursor) : Infinity;
    const index = rotate && Number.isFinite(at)
      ? nextReview(input, pending, blocks, at, new Set([...learnedUnits, ...scheduledLearnUnits])) : 0;
    const task = pending.splice(index, 1)[0]!;
    const prereqOk = task.required_unit_ids.every((u) => learnedUnits.has(u) || scheduledLearnUnits.has(u));
    const phase = unfinishedByCourse.get(task.course_id);
    const waitingForLearning = task.activity !== "LEARN" && !!phase?.learning.size;
    const waitingForPaper = task.activity === "REVIEW" && !!phase?.papers.size;
    if (!prereqOk || waitingForLearning || waitingForPaper) {
      unplaced.push({ task_id: task.task_id, reason: "PREREQUISITE" });
      continue;
    }
    // 구현 가정: 이 과목의 마지막 배정은 한국 시각 시험일 0시까지 끝나야 한다.
    const examDate = courseById.get(task.course_id)?.exam_date ?? "9999-12-31";
    const examDeadline = Date.parse(`${examDate}T00:00:00+09:00`);
    // 구현 가정: 예상시간이 없는 블록은 60분(MAX_BLOCK_MINUTES)으로 봄
    const estimate = input.estimatedMinutes[task.task_id] ?? MAX_BLOCK_MINUTES;
    let minutesLeft = Math.ceil(estimate / ALLOCATION_MINUTES) * ALLOCATION_MINUTES;
    const placed: ScheduleBlock[] = [];
    let split = 0;
    let localWi = wi;
    let lastStudyEnd = cursor;
    let localStudy = studySinceBreak;

    while (minutesLeft > 0 && localWi < windows.length) {
      // 다음 배정이 있을 때만 휴식을 확보한다. 이미 비어 있던 시간도 10분에 포함한다.
      let localCursor = localStudy === STUDY_BEFORE_BREAK ? lastStudyEnd + BREAK_MINUTES * 60000 : lastStudyEnd;
      const w = windows[localWi]!;
      localCursor = Math.max(localCursor, w.start);
      const free = Math.floor((Math.min(w.end, examDeadline) - localCursor) / (60000 * ALLOCATION_MINUTES)) * ALLOCATION_MINUTES;
      if (free <= 0) {
        localWi++;
        continue;
      }
      // 구현 가정: 온전한 10분 휴식 전까지는 짧은 공백 양쪽의 학습을 누적한다.
      if (localCursor - lastStudyEnd >= BREAK_MINUTES * 60000) localStudy = 0;
      const len = Math.min(minutesLeft, MAX_BLOCK_MINUTES, free, STUDY_BEFORE_BREAK - localStudy);
      const start = localCursor;
      const end = start + len * 60000;
      placed.push({ task_id: task.task_id, start: new Date(start).toISOString(), end: new Date(end).toISOString(), split_index: split++ });
      minutesLeft -= len;
      lastStudyEnd = end;
      localStudy += len;
    }

    if (minutesLeft > 0) {
      unplaced.push({ task_id: task.task_id, reason: "NO_CAPACITY" });
      continue;
    }
    blocks.push(...placed);
    phase?.learning.delete(task.task_id);
    phase?.papers.delete(task.task_id);
    wi = localWi;
    cursor = lastStudyEnd;
    studySinceBreak = localStudy;
    if (task.activity === "LEARN") {
      for (const item of task.items) if (item.scope_ref.kind === "UNIT") scheduledLearnUnits.add(item.scope_ref.id);
    }
  }

  return { blocks, unplaced };
}
