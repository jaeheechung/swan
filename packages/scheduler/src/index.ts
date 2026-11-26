/**
 * 스케줄링 엔진 (코드, LLM 아님) — 명세 §7, §9
 *
 * 입력: 7번 태스크 블록 + 과목(시험일·중요도) + 가용 시간 구간 + 현재 시각
 * 출력: 시각별 배정(ScheduleBlock) 또는 배치 불가 블록(보류 후보)
 *
 * ⚠️ 아래 greedy는 "끝까지 흐름이 돌게 하기 위한" 베이스라인입니다.
 *    우선순위 가중치·복습 간격·교차 배치·보류 순서(§11 미정)는 스케줄러 담당이 교체합니다.
 *
 * TODO(스케줄러 파트): 휴식의 기본 규칙은 #99에 따르며 추가 예외는 미정이다.
 *   - 정책: 우선순위 가중치, 복습 간격(review_anchor_task_id 활용), 교차 배치, 보류 순서, 블록 사이 휴식
 *   - 여유시간 10%가 최초 계획뿐 아니라 재계획 때마다 붙음 (명세는 "최초 계획 여유시간 10%")
 *   - F11 핵심 충돌(기본 학습·첫 인출끼리) 후보 비교 결과는 아직 없음 (unplaced만 반환)
 *
 * 계획 블록은 10분 단위로 최대 60분까지 배정한다 (#89·#90).
 */
import { reserveFirstReviews } from "./first-review";
import type { Course, Task } from "@swan/contracts";
import { effectiveAvailability, type AvailabilityChanges, type AvailabilityWindow } from "./dated-availability";
export type { AvailabilityWindow, WeeklyAvailability } from "./dated-availability";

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
  return reserveFirstReviews(input, (order) => allocateInOrder(input, order));
}

function allocateInOrder(input: ScheduleInput, order?: ReadonlyMap<string, number>): ScheduleResult {
  const now = new Date(input.now).getTime();
  const courseById = new Map(input.courses.map((c) => [c.course_id, c]));

  // 이미 지난 구간은 가용시간으로 쓰지 않는다 (§9-11)
  const sortedWindows = input.windows
    .map((w) => ({ start: Math.max(new Date(w.start).getTime(), now), end: new Date(w.end).getTime() }))
    .filter((w) => w.end > w.start)
    .sort((a, b) => a.start - b.start);
  // 겹치거나 맞닿은 가용 구간은 연속된 시간이다. 입력 경계에서 10분 미만의 조각을 잃지 않는다.
  const windows: typeof sortedWindows = [];
  for (const window of sortedWindows) {
    const previous = windows.at(-1);
    if (previous && previous.end >= window.start) previous.end = Math.max(previous.end, window.end);
    else windows.push(window);
  }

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

  for (const task of pending) {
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
    // 구현 가정: 10% 여유는 가용시간을 따로 남기는 대신 블록마다 예상시간 × 1.1(올림)로 반영.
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
      const free = Math.floor((Math.min(w.end, examDeadline) - localCursor) / 60000);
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
