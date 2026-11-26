/**
 * 스케줄링 엔진 (코드, LLM 아님) — 명세 §7, §9
 *
 * 입력: 7번 태스크 블록 + 과목(시험일·중요도) + 가용 시간 구간 + 현재 시각
 * 출력: 시각별 배정(ScheduleBlock) 또는 배치 불가 블록(보류 후보)
 *
 * ⚠️ 아래 greedy는 "끝까지 흐름이 돌게 하기 위한" 베이스라인입니다.
 *    우선순위 가중치·복습 간격·교차 배치·보류 순서(§11 미정)는 스케줄러 담당이 교체합니다.
 *
 * TODO(스케줄러 파트):
 *   - 정책: 우선순위 가중치, 복습 간격(review_anchor_task_id 활용), 교차 배치, 보류 순서, 블록 사이 휴식
 *   - 시험일 마감을 UTC 0시로 계산 → 한국 시각으로는 시험 당일 오전 9시 전까지 배정될 수 있음
 *   - F11 핵심 충돌(기본 학습·첫 인출끼리) 후보 비교 결과는 아직 없음 (unplaced만 반환)
 *
 * 계획 블록은 10분 단위로 최대 60분까지 배정한다 (#89·#90).
 */
import type { Course, Task } from "@swan/contracts";

export const MAX_BLOCK_MINUTES = 60;
const ALLOCATION_MINUTES = 10;

/** 가용 시간 구간 (Google Calendar 빈 시간 등에서 계산). ISO 8601 */
export interface AvailabilityWindow {
  start: string;
  end: string;
}

/** 시각별 배정 (Data §9 참고안). 원본 Task와 구별되는 배정 단위 */
export interface ScheduleBlock {
  task_id: string;
  start: string;
  end: string;
  /** 한 Task가 여러 배정으로 나뉠 때의 순번 (회독 차수와 다름) */
  split_index: number;
}

export interface ScheduleInput {
  now: string;
  courses: Course[];
  tasks: Task[];
  /** task_id → 잔여 예상시간(분). 예상시간 보정(F08)은 별도 모듈 */
  estimatedMinutes: Record<string, number>;
  /** 실제 학습 완료가 확인된 unit_id (선행학습 판단용) */
  completedUnitIds: string[];
  windows: AvailabilityWindow[];
}

export interface ScheduleResult {
  blocks: ScheduleBlock[];
  /** 기한·가용시간 내 배치하지 못한 task_id → F10 보류 후보 */
  unplaced: { task_id: string; reason: "NO_CAPACITY" | "PREREQUISITE" }[];
}

const PRIORITY_WEIGHT = { HIGH: 0, NORMAL: 1, LOW: 2 } as const; // 구현 가정
const ACTIVITY_ORDER = { LEARN: 0, RECALL: 1, REVIEW: 2 } as const; // 학습 → 인출 선행관계

export function schedule(input: ScheduleInput): ScheduleResult {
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

  const pending = input.tasks
    .filter((t) => t.remaining_percent > 0)
    .sort((a, b) => {
      const ca = courseById.get(a.course_id);
      const cb = courseById.get(b.course_id);
      return (
        (ca?.exam_date ?? "").localeCompare(cb?.exam_date ?? "") ||
        PRIORITY_WEIGHT[ca?.priority_level ?? "NORMAL"] - PRIORITY_WEIGHT[cb?.priority_level ?? "NORMAL"] ||
        (a.tier === b.tier ? 0 : a.tier === "CORE" ? -1 : 1) ||
        a.round_no - b.round_no ||
        ACTIVITY_ORDER[a.activity] - ACTIVITY_ORDER[b.activity]
      );
    });

  const learnedUnits = new Set(input.completedUnitIds);
  const scheduledLearnUnits = new Set<string>();
  const blocks: ScheduleBlock[] = [];
  const unplaced: ScheduleResult["unplaced"] = [];
  let wi = 0;
  let cursor = windows[0]?.start ?? now;

  for (const task of pending) {
    const prereqOk = task.required_unit_ids.every((u) => learnedUnits.has(u) || scheduledLearnUnits.has(u));
    if (!prereqOk) {
      unplaced.push({ task_id: task.task_id, reason: "PREREQUISITE" });
      continue;
    }
    const examEnd = new Date(`${courseById.get(task.course_id)?.exam_date ?? "9999-12-31"}T00:00:00Z`).getTime(); // 구현 가정: 시험 당일 0시 전까지만 배정 (시간대 정책 미정)
    // 구현 가정: 예상시간이 없는 블록은 60분(MAX_BLOCK_MINUTES)으로 봄
    const estimate = input.estimatedMinutes[task.task_id] ?? MAX_BLOCK_MINUTES;
    let minutesLeft = Math.ceil(estimate / ALLOCATION_MINUTES) * ALLOCATION_MINUTES;
    const placed: ScheduleBlock[] = [];
    let split = 0;
    let localWi = wi;
    let localCursor = cursor;

    while (minutesLeft > 0 && localWi < windows.length) {
      const w = windows[localWi]!;
      localCursor = Math.max(localCursor, w.start);
      const slots = Math.floor((Math.min(w.end, examEnd) - localCursor) / (60000 * ALLOCATION_MINUTES));
      const free = slots * ALLOCATION_MINUTES;
      if (free <= 0) {
        localWi++;
        continue;
      }
      const len = Math.min(minutesLeft, MAX_BLOCK_MINUTES, free);
      const start = localCursor;
      const end = start + len * 60000;
      placed.push({ task_id: task.task_id, start: new Date(start).toISOString(), end: new Date(end).toISOString(), split_index: split++ });
      minutesLeft -= len;
      localCursor = end;
    }

    if (minutesLeft > 0) {
      unplaced.push({ task_id: task.task_id, reason: "NO_CAPACITY" });
      continue;
    }
    blocks.push(...placed);
    wi = localWi;
    cursor = localCursor;
    if (task.activity === "LEARN") {
      for (const item of task.items) if (item.scope_ref.kind === "UNIT") scheduledLearnUnits.add(item.scope_ref.id);
    }
  }

  return { blocks, unplaced };
}
