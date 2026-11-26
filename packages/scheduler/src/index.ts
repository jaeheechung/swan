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
 *   - 여유시간 10%가 최초 계획뿐 아니라 재계획 때마다 붙음 (명세는 "최초 계획 여유시간 10%")
 *   - 시험일 마감을 UTC 0시로 계산 → 한국 시각으로는 시험 당일 오전 9시 전까지 배정될 수 있음
 *   - F11 핵심 충돌(기본 학습·첫 인출끼리) 후보 비교 결과는 아직 없음 (unplaced만 반환)
 *
 * 확정 운영값(§4.3): 계획 블록당 최대 60분, 최초 계획 10% 여유시간.
 */
import { resolveCoreConflicts } from "./core-conflicts";
import type { Course, Task } from "@swan/contracts";

export const MAX_BLOCK_MINUTES = 60;
export const SLACK_RATIO = 0.1;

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
  /**
   * unit_id → 실제 학습 완료 시각(UTC ISO 8601, #96). completedUnitIds의 부분집합 (완료 기록이 없으면 키 없음).
   * - 계획상 종료 시각(ScheduleBlock.end·배정 end_at)과 다름: 수행률 응답으로 잔여율이 처음 0이 된 기록의 생성 시각.
   *   하루 정리로 늦게 응답하면 그 응답 시각이 됨.
   * - 서버/DB 시계 기준이라 now보다 늦을 수 있음 — completed_at <= now를 가정하지 않는다.
   * - 한 단원의 첫 학습(가장 낮은 회차)이 여러 LEARN으로 나뉘면 모두 끝나야 완료, 시각은 마지막 조각의 완료 시각.
   *   F09 추가 요청으로 만든 LEARN·2회독 이상은 보강이라 완료 판단·시각에 쓰지 않음 (completedUnitIds도 같은 규칙).
   * TODO(스케줄러 파트): 아직 배치에 쓰지 않음. 복습 간격·최근성 판단에 쓸지,
   *   출처(수행률 기록 생성 시각 vs 세션 종료 시각)를 백엔드와 확정.
   */
  unitCompletedAt?: Record<string, string>;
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

export function schedule(input: ScheduleInput): ScheduleResult {
  return resolveCoreConflicts(input, (promote, defer) => allocate(input, promote, defer));
}

function allocate(input: ScheduleInput, promote?: string, defer?: string): SchedulePlan {
  const now = new Date(input.now).getTime();
  const courseById = new Map(input.courses.map((c) => [c.course_id, c]));

  // 이미 지난 구간은 가용시간으로 쓰지 않는다 (§9-11)
  const windows = input.windows
    .map((w) => ({ start: Math.max(new Date(w.start).getTime(), now), end: new Date(w.end).getTime() }))
    .filter((w) => w.end > w.start)
    .sort((a, b) => a.start - b.start);

  // 배정할 수 없었던 핵심 과업을 같은 자리의 다른 후보보다 먼저 시도한다.
  // 선행 학습과 같은 과목 내 활동 순서는 원래 비교 규칙으로 처리한다.
  const sorted = input.tasks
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

  const pending = sorted.slice();
  const early = pending.findIndex(t => t.task_id === defer);
  const late = pending.findIndex(t => t.task_id === promote);
  if (early >= 0 && late > early) {
    const [preferred] = pending.splice(late, 1);
    pending.splice(early, 0, preferred!);
  }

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
    // 구현 가정: 10% 여유는 가용시간을 따로 남기는 대신 블록마다 예상시간 × 1.1(올림)로 반영.
    // 구현 가정: 예상시간이 없는 블록은 60분(MAX_BLOCK_MINUTES)으로 봄
    let minutesLeft = Math.ceil((input.estimatedMinutes[task.task_id] ?? MAX_BLOCK_MINUTES) * (1 + SLACK_RATIO));
    const placed: ScheduleBlock[] = [];
    let split = 0;
    let localWi = wi;
    let localCursor = cursor;

    while (minutesLeft > 0 && localWi < windows.length) {
      const w = windows[localWi]!;
      localCursor = Math.max(localCursor, w.start);
      const free = Math.floor((Math.min(w.end, examEnd) - localCursor) / 60000);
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
