/**
 * 화면 조회 모델 (순수 함수) — S02 스케줄, S03 전체 과업
 *
 * 같은 Task를 날짜·시각(S02)과 과목·활동(S03)이라는 다른 위계로 보여줍니다 (§4.6).
 * 한 Task가 여러 배정으로 나뉘어도 Task는 한 번만 집계합니다 (§10.2 "하나의 과업이 여러 실행 블록으로 분할").
 */
import { type Activity, cumulativeCompletion, isCompleted, type PlanData, type Task } from "@swan/contracts";
import type { HoldCandidate, HoldReason, ReviewMark, ReviewStatus, ScheduleBlockRecord, TaskPlanMeta } from "@swan/db";

export type { ReviewStatus } from "@swan/db";

export interface TaskSummary {
  task_id: string;
  course_id: string;
  course_name: string;
  activity: Activity;
  round_no: number;
  tier: Task["tier"];
  remaining_percent: number;
  /** 전체 누적 완료율 = 100 − 잔여율 (사용자가 입력하는 "이번 수행률"과 다름) */
  completion_percent: number;
  instruction_text: string | null;
  estimated_minutes: number | null;
  resume_note: string | null;
  /** 범위 표시용 이름: 단원명 / "자료 라벨 문항번호" (ID 아님) */
  scope_labels: string[];
}

/** 범위 참조 → 사용자가 알아보는 이름 */
export function scopeLabels(task: Task, plan: Pick<PlanData, "units" | "problemSets" | "questions">): string[] {
  const units = new Map(plan.units.map((u) => [u.unit_id, u]));
  const questions = new Map(plan.questions.map((q) => [q.question_id, q]));
  const sets = new Map(plan.problemSets.map((p) => [p.problem_set_id, p]));
  return [...task.items]
    .sort((a, b) => a.order - b.order)
    .map(({ scope_ref: { kind, id } }) => {
      if (kind === "UNIT") return units.get(id)?.name ?? id;
      const q = questions.get(id);
      if (!q) return id;
      return `${sets.get(q.problem_set_id)?.label ?? ""} ${q.label}번`.trim();
    });
}

export function summarizeTasks(plan: PlanData, meta: TaskPlanMeta[]): Map<string, TaskSummary> {
  const courseName = new Map(plan.courses.map((c) => [c.course_id, c.name]));
  const metaById = new Map(meta.map((m) => [m.task_id, m]));
  return new Map(
    plan.tasks.map((t) => [
      t.task_id,
      {
        task_id: t.task_id,
        course_id: t.course_id,
        course_name: courseName.get(t.course_id) ?? "",
        activity: t.activity,
        round_no: t.round_no,
        tier: t.tier,
        remaining_percent: t.remaining_percent,
        completion_percent: cumulativeCompletion(t),
        instruction_text: metaById.get(t.task_id)?.instruction_text ?? null,
        estimated_minutes: metaById.get(t.task_id)?.estimated_minutes ?? null,
        resume_note: t.resume_note,
        scope_labels: scopeLabels(t, plan),
      },
    ]),
  );
}

/** 시작·종료 시각 (ISO 8601) */
export interface TimeRange {
  start: string;
  end: string;
}

export interface ScheduleViewInput {
  now: string;
  plan: PlanData;
  meta: TaskPlanMeta[];
  /** 화면에 보여 줄 공부 가능 구간 (날짜 구간 + 펼친 요일 패턴, 스케줄러 listAvailableWindows) */
  availability: TimeRange[];
  blocks: ScheduleBlockRecord[];
  holds: HoldCandidate[];
  /** 배정에 연결된 수행률 기록 (repo.listReviewMarks) — 지난 배정의 review_status 판정용 */
  marks: ReviewMark[];
}

export interface ScheduleView {
  now: string;
  windows: TimeRange[];
  /**
   * review_status(#88): 지난 배정(is_past)이면 그 배정에 연결된 수행률 기록으로 판정, 앞으로의·진행 중 배정은 null.
   * 화면의 "정리 필요" = UNRECORDED && task.remaining_percent > 0 (완료된 블록은 정리 대상 아님)
   */
  blocks: (ScheduleBlockRecord & { is_past: boolean; review_status: ReviewStatus | null; task: TaskSummary })[];
  holds: { task_id: string; reason: HoldReason; computed_at: string; task: TaskSummary }[];
}

/**
 * 지난 배정 하나의 기록 상태 (순수 함수). percents = 그 배정에 연결된 수행률 기록들의 수행률.
 * 구현 가정(#88): 기록 없음 → UNRECORDED(결과 미확인 — 자동 0% 없음), 양수가 하나라도 있으면 RECORDED(실제 수행 사실 우선),
 * 모두 0이면 CONFIRMED_ZERO(사용자가 명시적으로 0% 확인)
 */
export function reviewStatusOf(percents: number[]): ReviewStatus {
  if (percents.length === 0) return "UNRECORDED";
  return percents.some((p) => p > 0) ? "RECORDED" : "CONFIRMED_ZERO";
}

/** S02: 시각별 배정 + 보류 후보. 지난 배정도 기록으로 함께 보여줍니다 (is_past, review_status). */
export function buildScheduleView(input: ScheduleViewInput): ScheduleView {
  const summaries = summarizeTasks(input.plan, input.meta);
  const now = new Date(input.now).getTime();
  const percentsByBlock = new Map<string, number[]>();
  for (const m of input.marks) percentsByBlock.set(m.block_id, [...(percentsByBlock.get(m.block_id) ?? []), m.progress_percent]);
  const blocks = input.blocks
    .flatMap((b) => {
      const task = summaries.get(b.task_id);
      if (!task) return [];
      const is_past = new Date(b.end).getTime() <= now;
      // 구현 가정(#88): 정리 대상은 끝난 배정(end ≤ now)만 — 진행 중 구간은 아직 null (§4.7 "예정 시각이 지났는데")
      const review_status = is_past ? reviewStatusOf(percentsByBlock.get(b.block_id) ?? []) : null;
      return [{ ...b, is_past, review_status, task }];
    })
    .sort((a, b) => a.start.localeCompare(b.start) || a.split_index - b.split_index);
  const holds = input.holds.flatMap((h) => {
    const task = summaries.get(h.task_id);
    return task ? [{ ...h, task }] : [];
  });
  return { now: input.now, windows: input.availability, blocks, holds };
}

export interface OverviewInput {
  now: string;
  plan: PlanData;
  meta: TaskPlanMeta[];
  blocks: ScheduleBlockRecord[];
  holds: HoldCandidate[];
  /** task_id → 종료된 세션의 실제 학습시간 합(초) */
  activeSeconds: Record<string, number>;
}

export interface OverviewTask extends TaskSummary {
  /** 아래 세 값은 서로 배타적이지 않습니다 — 부분 수행이면서 보류 후보일 수 있음 (§4.6) */
  is_completed: boolean;
  is_partially_done: boolean;
  hold: { reason: HoldReason } | null;
  active_seconds: number;
  /** 앞으로(끝나지 않은) 배정 수. Task 수를 세는 값이 아님 */
  future_block_count: number;
  next_block_start: string | null;
}

export interface OverviewCourse {
  course_id: string;
  name: string;
  exam_date: string;
  priority_level: PlanData["courses"][number]["priority_level"];
  counts: { tasks: number; completed: number; partially_done: number; on_hold: number };
  activities: { activity: Activity; tasks: OverviewTask[] }[];
}

const ACTIVITIES: Activity[] = ["LEARN", "RECALL", "REVIEW"];

/** S03: 과목 → 활동 → Task. Task마다 한 번만 나옵니다. */
export function buildOverview(input: OverviewInput): { now: string; courses: OverviewCourse[] } {
  const summaries = summarizeTasks(input.plan, input.meta);
  const now = new Date(input.now).getTime();
  const holdByTask = new Map(input.holds.map((h) => [h.task_id, h]));
  const futureByTask = new Map<string, ScheduleBlockRecord[]>();
  for (const b of input.blocks) {
    if (new Date(b.end).getTime() <= now) continue;
    futureByTask.set(b.task_id, [...(futureByTask.get(b.task_id) ?? []), b]);
  }

  const courses = input.plan.courses.map((course): OverviewCourse => {
    const tasks = input.plan.tasks
      .filter((t) => t.course_id === course.course_id)
      .map((t): OverviewTask => {
        const future = (futureByTask.get(t.task_id) ?? []).map((b) => b.start).sort();
        const hold = holdByTask.get(t.task_id);
        return {
          ...summaries.get(t.task_id)!,
          is_completed: isCompleted(t),
          is_partially_done: t.remaining_percent > 0 && t.remaining_percent < 100,
          hold: hold ? { reason: hold.reason } : null,
          active_seconds: input.activeSeconds[t.task_id] ?? 0,
          future_block_count: future.length,
          next_block_start: future[0] ?? null,
        };
      });
    return {
      course_id: course.course_id,
      name: course.name,
      exam_date: course.exam_date,
      priority_level: course.priority_level,
      counts: {
        tasks: tasks.length,
        completed: tasks.filter((t) => t.is_completed).length,
        partially_done: tasks.filter((t) => t.is_partially_done).length,
        on_hold: tasks.filter((t) => t.hold).length,
      },
      activities: ACTIVITIES.map((activity) => ({
        activity,
        // 같은 활동 안에서는 차수 순 (같은 차수는 생성 순 유지)
        tasks: tasks.filter((t) => t.activity === activity).sort((a, b) => a.round_no - b.round_no),
      })),
    };
  });
  return { now: input.now, courses };
}

// ───────────────────────── F09 추가 블록 요청 응답 ─────────────────────────

export interface AddedTask {
  task: TaskSummary;
  /**
   * SCHEDULED: 앞으로의(또는 지난 기록) 배정이 있음 / HELD: 보류 후보(F10 — 자리 부족·선행 미충족도 정상 결과, 보류 ≠ 삭제)
   * NONE: 둘 다 아님 (재전송 때 이미 완료했거나 실행 중이라 이번 배치에서 빠진 경우 등)
   */
  placement: "SCHEDULED" | "HELD" | "NONE";
  hold_reason: HoldReason | null;
  blocks: { block_id: string; start: string; end: string; is_past: boolean }[];
}

/**
 * 추가 요청으로 만든 블록의 현재 상태 (순수 함수). task_ids 순서대로, view의 배정·보류 후보에서 찾음.
 * summaries에 없는 ID(데모 초기화 등으로 사라짐)는 건너뜀. 배정과 보류 후보가 함께 있으면(정상 경로에서는 없음) 배정을 우선.
 */
export function describeAddedTasks(taskIds: string[], view: ScheduleView, summaries: Map<string, TaskSummary>): AddedTask[] {
  return taskIds.flatMap((id): AddedTask[] => {
    const task = summaries.get(id);
    if (!task) return [];
    const blocks = view.blocks
      .filter((b) => b.task_id === id)
      .map((b) => ({ block_id: b.block_id, start: b.start, end: b.end, is_past: b.is_past }));
    const hold = view.holds.find((h) => h.task_id === id);
    const placement = blocks.length > 0 ? "SCHEDULED" : hold ? "HELD" : "NONE";
    return [{ task, placement, hold_reason: placement === "HELD" ? hold!.reason : null, blocks }];
  });
}
