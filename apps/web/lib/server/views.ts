/**
 * 화면 조회 모델 (순수 함수) — S02 스케줄, S03 전체 과업
 *
 * 같은 Task를 날짜·시각(S02)과 과목 → 대단원 → 중단원 → 활동(S03, #104)이라는 다른 위계로 보여줍니다 (§4.6).
 * 한 Task가 여러 배정으로 나뉘어도 Task는 한 번만 집계합니다 (§10.2 "하나의 과업이 여러 실행 블록으로 분할").
 */
import { type Activity, cumulativeCompletion, isCompleted, type PlanData, type Task } from "@swan/contracts";
import type {
  ConflictPlan,
  CoreConflictRecord,
  HoldCandidate,
  HoldReason,
  ReviewMark,
  ReviewStatus,
  ScheduleBlockRecord,
  TaskPlanMeta,
} from "@swan/db";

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
  /** 마지막 재계획의 핵심 충돌 (repo.getCoreConflict, #101). 없으면 null */
  conflict?: CoreConflictRecord | null;
}

/**
 * F11 핵심 충돌 선택지 (#101). 과목 중요도 등 우선조건까지 같은 두 핵심 과업 중 하나만 남길 수 있을 때만 나옴 —
 * 통상적인 보류(holds)와 구분. 두 안 모두 가용시간·마감·선행조건을 지키는 실행 가능한 배정안.
 * chosen_task_id: 사용자가 고른 안이 지금 일정에 적용돼 있으면 남긴 과업, 아직 고르지 않았으면 null(기본안 = options[0] 적용 중).
 * 고르기: POST /api/core-conflict/choice {conflict_id, keep_task_id}. 고른 뒤에도 다른 안으로 바꿀 수 있음.
 */
export interface CoreConflictView {
  conflict_id: string;
  task_ids: [string, string];
  chosen_task_id: string | null;
  options: (ConflictPlan & { keep_task_id: string; hold_task_id: string; task: TaskSummary | null; held_task: TaskSummary | null })[];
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
  /** 사용자의 선택이 필요한 핵심 충돌 (#101). 없으면 null */
  core_conflict: CoreConflictView | null;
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
  return { now: input.now, windows: input.availability, blocks, holds, core_conflict: coreConflictView(input.conflict ?? null, summaries) };
}

/** 저장된 충돌 → 화면 모델. 안마다 남기는 과업 = 그 안의 배정에 들어간 쪽 (스케줄러 순서상 options[i]는 task_ids[i]를 남김) */
function coreConflictView(conflict: CoreConflictRecord | null, summaries: Map<string, TaskSummary>): CoreConflictView | null {
  if (!conflict) return null;
  const [a, b] = conflict.task_ids;
  const options = conflict.options.map((o, i) => {
    const keep = o.blocks.some((x) => x.task_id === a) ? a : o.blocks.some((x) => x.task_id === b) ? b : conflict.task_ids[i]!;
    const hold = keep === a ? b : a;
    return { ...o, keep_task_id: keep, hold_task_id: hold, task: summaries.get(keep) ?? null, held_task: summaries.get(hold) ?? null };
  });
  return { conflict_id: conflict.conflict_id, task_ids: conflict.task_ids, chosen_task_id: conflict.chosen_task_id, options };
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
  /**
   * 이 Task가 다루는 중단원 ID (#104) — 범위의 UNIT + 문항(QUESTION)의 unit_ids, 중복 없이 대단원 순 → display_order → 조회 순(DB에서는 unit_id 순).
   * 첫 번째가 S03에서 이 Task를 놓는 중단원. 빈 배열이면 과목의 unassigned에 놓임. 다른 과목의 중단원은 넣지 않음.
   */
  unit_ids: string[];
}

/**
 * Task 수 집계. 배정(블록) 수가 아니라 Task 수를 셉니다 — 여러 배정으로 나뉜 Task도 한 번.
 * 세 상태는 서로 배타적이지 않습니다 (부분 수행이면서 보류 후보일 수 있음).
 */
export interface OverviewCounts {
  tasks: number;
  completed: number;
  partially_done: number;
  on_hold: number;
}

export interface OverviewActivityGroup {
  activity: Activity;
  tasks: OverviewTask[];
}

export interface OverviewUnit {
  unit_id: string;
  name: string;
  display_order: number;
  /** 이 중단원에 놓인 Task만 집계 (대표 중단원 기준이라 대단원 집계 = 중단원 집계의 합) */
  counts: OverviewCounts;
  /** 활동 셋을 항상 LEARN → RECALL → REVIEW 순으로 (Task가 없으면 빈 목록) */
  activities: OverviewActivityGroup[];
}

export interface OverviewChapter {
  chapter_id: string;
  name: string;
  /** = 아래 중단원 counts의 합 */
  counts: OverviewCounts;
  units: OverviewUnit[];
}

export interface OverviewCourse {
  course_id: string;
  name: string;
  exam_date: string;
  priority_level: PlanData["courses"][number]["priority_level"];
  /** 과목 전체 Task 집계 = 대단원 counts의 합 + unassigned 집계 */
  counts: OverviewCounts;
  /**
   * 기존 표시용 과목 → 활동 묶음 (변경 없음).
   * TODO(백엔드 파트): 화면이 chapters로 바뀐 뒤 제거
   */
  activities: OverviewActivityGroup[];
  /**
   * S03 과목 → 대단원 → 중단원 → 활동 → Task (#104). 각 Task는 대표 중단원(unit_ids[0]) 한 곳에만 나옵니다.
   * 과업이 없는 대단원·중단원도 빈 목록·0 집계로 포함.
   * TODO(프론트 파트): app/tasks에서 chapters[].units[].activities로 그리고, unassigned가 있으면 따로 표시,
   * unit_ids가 둘 이상이면 "함께 다루는 중단원" 칩 표시(선택), 과목 머리의 "블록 {counts.tasks}" 문구는 Task 수이므로 "과업"으로
   */
  chapters: OverviewChapter[];
  /** 중단원을 찾지 못한 Task (unit_ids가 빈 배열) — 활동 → 차수 → 생성 순 */
  unassigned: OverviewTask[];
}

const ACTIVITIES: Activity[] = ["LEARN", "RECALL", "REVIEW"];

/** Task 수 집계 (§10.2 "하나의 과업이 여러 실행 블록으로 분할" — 배정이 아니라 Task를 셈) */
export function countTasks(tasks: OverviewTask[]): OverviewCounts {
  return {
    tasks: tasks.length,
    completed: tasks.filter((t) => t.is_completed).length,
    partially_done: tasks.filter((t) => t.is_partially_done).length,
    on_hold: tasks.filter((t) => t.hold).length,
  };
}

/** 같은 활동 안에서는 차수 순 (같은 차수는 생성 순 유지) */
function groupByActivity(tasks: OverviewTask[]): OverviewActivityGroup[] {
  return ACTIVITIES.map((activity) => ({
    activity,
    tasks: tasks.filter((t) => t.activity === activity).sort((a, b) => a.round_no - b.round_no),
  }));
}

/**
 * Task → 다루는 중단원 ID 목록 (순수 함수).
 * 구현 가정(#104): Task의 중단원 = 범위의 UNIT ∪ 문항(QUESTION)의 unit_ids. required_unit_ids(선행 조건)는 범위가 아니라 넣지 않음.
 * 없는 중단원·대단원이 없는 중단원·Task와 다른 과목의 중단원은 버림. 중복 없이
 * 대단원 순(plan.chapters 순서) → display_order → plan.units 조회 순(DB에서는 unit_id 순)으로 정렬 (TaskItem.order는 쓰지 않음).
 */
export function createUnitResolver(plan: Pick<PlanData, "chapters" | "units" | "questions">): (task: Task) => string[] {
  const chapterIndex = new Map(plan.chapters.map((c, i) => [c.chapter_id, { index: i, course_id: c.course_id }]));
  const rank = new Map<string, { course_id: string; key: [number, number, number] }>();
  plan.units.forEach((u, i) => {
    const ch = chapterIndex.get(u.chapter_id);
    if (ch) rank.set(u.unit_id, { course_id: ch.course_id, key: [ch.index, u.display_order, i] });
  });
  const questionUnits = new Map(plan.questions.map((q) => [q.question_id, q.unit_ids]));
  const compare = (a: string, b: string) => {
    const ka = rank.get(a)!.key;
    const kb = rank.get(b)!.key;
    return ka[0] - kb[0] || ka[1] - kb[1] || ka[2] - kb[2];
  };
  return (task) => {
    const ids = new Set<string>();
    for (const { scope_ref } of task.items) {
      const candidates = scope_ref.kind === "UNIT" ? [scope_ref.id] : (questionUnits.get(scope_ref.id) ?? []);
      for (const id of candidates) if (rank.get(id)?.course_id === task.course_id) ids.add(id);
    }
    return [...ids].sort(compare);
  };
}

/** S03: 과목 → 대단원 → 중단원 → 활동 → Task (#104). Task마다 한 번만 나옵니다 (기존 과목 → 활동 묶음도 함께). */
export function buildOverview(input: OverviewInput): { now: string; courses: OverviewCourse[] } {
  const summaries = summarizeTasks(input.plan, input.meta);
  const unitsOf = createUnitResolver(input.plan);
  const now = new Date(input.now).getTime();
  const holdByTask = new Map(input.holds.map((h) => [h.task_id, h]));
  const futureByTask = new Map<string, ScheduleBlockRecord[]>();
  for (const b of input.blocks) {
    if (new Date(b.end).getTime() <= now) continue;
    futureByTask.set(b.task_id, [...(futureByTask.get(b.task_id) ?? []), b]);
  }
  // 구현 가정(#104): 대단원 순서 = plan.chapters 순서 (Chapter에 순서 필드가 없고, DB는 created_at 순 = 입력 순으로 돌려줌).
  // 중단원 순서 = display_order → 조회 순(DB에서는 unit_id 순)
  const unitIndex = new Map(input.plan.units.map((u, i) => [u.unit_id, i]));
  const unitsByChapter = new Map<string, PlanData["units"]>();
  for (const u of input.plan.units) {
    let list = unitsByChapter.get(u.chapter_id);
    if (!list) unitsByChapter.set(u.chapter_id, (list = []));
    list.push(u);
  }
  for (const list of unitsByChapter.values()) {
    list.sort((a, b) => a.display_order - b.display_order || unitIndex.get(a.unit_id)! - unitIndex.get(b.unit_id)!);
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
          unit_ids: unitsOf(t),
        };
      });
    // 구현 가정(#104): #91 합의 전 임시: 여러 중단원에 걸친 과업은 첫 중단원에만 놓고,
    // unit_ids에 걸친 중단원 전체를 담아 화면이 '함께 다루는 중단원'을 표시할 수 있게 함.
    // 그래서 집계는 더해짐: 중단원 합 = 대단원, 대단원 합 + unassigned = 과목. 배정(블록)은 세지 않음
    const byPrimaryUnit = new Map<string, OverviewTask[]>();
    for (const t of tasks) {
      const primary = t.unit_ids[0];
      if (!primary) continue;
      let list = byPrimaryUnit.get(primary);
      if (!list) byPrimaryUnit.set(primary, (list = []));
      list.push(t);
    }
    const chapters = input.plan.chapters
      .filter((ch) => ch.course_id === course.course_id)
      .map((ch): OverviewChapter => {
        const units = (unitsByChapter.get(ch.chapter_id) ?? []).map((u): OverviewUnit => {
          const own = byPrimaryUnit.get(u.unit_id) ?? [];
          return { unit_id: u.unit_id, name: u.name, display_order: u.display_order, counts: countTasks(own), activities: groupByActivity(own) };
        });
        return {
          chapter_id: ch.chapter_id,
          name: ch.name,
          counts: countTasks(units.flatMap((u) => u.activities.flatMap((a) => a.tasks))),
          units,
        };
      });
    // 구현 가정(#104): 중단원을 찾지 못한 Task는 과목의 unassigned에 (과목 집계에는 포함). 과업 없는 대단원·중단원도 포함
    const unassigned = groupByActivity(tasks.filter((t) => t.unit_ids.length === 0)).flatMap((a) => a.tasks);
    return {
      course_id: course.course_id,
      name: course.name,
      exam_date: course.exam_date,
      priority_level: course.priority_level,
      counts: countTasks(tasks),
      activities: groupByActivity(tasks),
      chapters,
      unassigned,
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
