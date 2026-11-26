/**
 * 계획·재계획·조회 서비스 (백엔드)
 *
 * - LLM(에이전트)은 외부 AI 텍스트 해석(F02·F03, 실제 실라버스 파일 직접 해석 #168 포함)·최초 블록 구성(F04)·
 *   추가 블록 요청(F09)에서만 부릅니다.
 *   같은 과목+종류의 자료를 다시 내면 교체(#83, submitExternalSource) — 교체·판정은 코드.
 *   추가 요청(#82, requestExtraBlocks)은 새 블록 구성만 LLM, 상한·재전송 판정·재배정은 코드.
 * - 하루 정리(#88, submitDailyReview): 지난 배정마다 명시적 수행률을 recordProgress로 적용 + 재계획 한 번 (LLM 없음).
 * - 재배정·보류 후보·시간 배치는 @swan/scheduler(코드), 수행률은 repo.submitProgress(applyProgress)만 씁니다.
 * - 저장소와 에이전트를 인자로 받아 테스트에서 테스트 DB·결정적 ID를 쓸 수 있게 합니다.
 * - 동시성(#84): 여러 단계를 읽고 쓰는 서비스는 repo.runExclusive 안에서 넘겨받은 r만 씁니다.
 *   잠금 안에서 재계획은 replanLocked(r). LLM 호출은 잠금 밖(결과는 잠금 안에서 최신 상태로 다시 확인한 뒤 저장).
 *   구현 가정: 같은 사용자의 동시 요청은 병합하지 않고 직렬화 (§11 "중복 호출 병합" 미정) — 재계획은 코드라
 *   결정적이어서 순서대로 다시 해도 결과가 같음.
 */
import { createHash } from "node:crypto";
import {
  AgentInputError,
  AgentOutputError,
  DEFAULT_STUDY_INTENSITY,
  type ParseSyllabusResult,
  type PlanContext,
  type ReadSyllabusInput,
  type StudyIntensity,
  type SwanAgent,
} from "@swan/agent";
import type { Chapter, Course, PlanData, ProblemSet, QuestionItem, StudyUnit, Task } from "@swan/contracts";
import {
  assertSourceReplaceable,
  type AvailabilityWindow,
  type CalendarBusyInterval,
  ConflictError,
  type ConflictPlan,
  type CourseUpdate,
  type ExternalSourceKind,
  assertSameExtraRequest,
  ExtraRequestInput,
  type ExtraRequestRecord,
  type LockedRepository,
  LockTimeoutError,
  NotFoundError,
  PlanValidationError,
  type ProgressRecord,
  type ProgressSubmission,
  type Repository,
  type ResumeNoteUpdate,
  type ReviewInput,
  type ReviewStatus,
  computeActiveSeconds,
  hasReplacementTargets,
  type SourceRemovedCounts,
  splitForReplacement,
  type TaskPlanMeta,
  type WindowInput,
} from "@swan/db";
import { listAvailableWindows, type ScheduleInput, type SchedulePlan, type ScheduleResult, schedule } from "@swan/scheduler";
import { completedTaskEnds, completedUnitIds, remainingEstimate } from "@/lib/shared/plan-math";
import { fromStoredSlot, toSchedulerWeekly, toStoredSlot, type WeeklySlot } from "@/lib/shared/weekly-availability";
import {
  type AddedTask,
  buildOverview,
  buildScheduleView,
  describeAddedTasks,
  reviewStatusOf,
  type ScheduleView,
  scopeLabels,
  type TimeRange,
  summarizeTasks,
} from "./views";

const contextOf = (plan: PlanData): PlanContext => ({
  courses: plan.courses,
  chapters: plan.chapters,
  units: plan.units,
  problemSets: plan.problemSets,
  questions: plan.questions,
});

/** 지정한 과목의 3·4번 데이터만 남긴 에이전트 맥락 (최초 계획·추가 요청 공용) */
function contextForCourses(plan: PlanData, courses: Course[]): PlanContext {
  const ids = new Set(courses.map((c) => c.course_id));
  const chapters = plan.chapters.filter((c) => ids.has(c.course_id));
  const chapterIds = new Set(chapters.map((c) => c.chapter_id));
  const problemSets = plan.problemSets.filter((p) => ids.has(p.course_id));
  const setIds = new Set(problemSets.map((p) => p.problem_set_id));
  return {
    courses,
    chapters,
    units: plan.units.filter((u) => chapterIds.has(u.chapter_id)),
    problemSets,
    questions: plan.questions.filter((q) => setIds.has(q.problem_set_id)),
  };
}

// ───────────────────────── 재계획 (코드) ─────────────────────────

/**
 * 남은 계획을 코드로 다시 계산해 저장합니다 (§4.5 재계획 트리거: 태스크 종료·가용시간 변경·새 블록 추가).
 *
 * - 잔여율 > 0 인 같은 블록을 메모와 함께 다시 배치, 잔여율 0은 제외 (스케줄러가 거름)
 * - 이미 지난 시간은 가용시간이 아님 (스케줄러가 now로 자름)
 * - 완료 단원과 Task별 실제 완료 시각(#96, completedTaskEnds)을 엔진에 넘김 — 입력은 loadReplanInput이 만듦
 * - 구현 가정: 실행 중(RUNNING·PAUSED) 세션이 붙은 배정은 그대로 두고, 그 구간은 가용시간에서 빼며
 *   그 Task는 이번 배치에서 제외 (§11 "실행 중 과업 보호")
 *
 * - 같은 사용자의 재계획·쓰기는 소유자 잠금으로 직렬화 (#84): 읽기~계산~저장이 한 트랜잭션이라
 *   동시에 와도 배정은 한 벌만 남음
 *
 * TODO(백엔드 파트): 블록 없이 시작한 세션의 Task는 보호되지 않음 (보호 대상은 db의 listLockedBlocks가 정함)
 * TODO(스케줄러 파트): 실행 중인 LEARN의 단원은 선행학습으로 인정하지 않아, 그에 걸린 인출이 잠시
 *   PREREQUISITE 보류 후보가 될 수 있음 (세션 종료 후 재계획에서 풀림)
 */
export async function replan(repo: Repository, ownerId: string, now: Date = new Date()): Promise<ScheduleView> {
  return repo.runExclusive(ownerId, (r) => replanLocked(r, ownerId, now));
}

/** 재계획 입력과, 저장 뒤 화면 응답에 다시 쓰는 조회 결과 */
export interface ReplanInput {
  input: ScheduleInput;
  plan: PlanData;
  meta: TaskPlanMeta[];
  /** 화면용 공부 가능 구간 (날짜 구간 + 펼친 요일 패턴) */
  availability: TimeRange[];
}

/**
 * 재계획 엔진 입력을 만듦. 조회만 하므로 잠금 없음 (replanLocked는 잠금 안에서 r로 부름 — 같은 트랜잭션이라
 * 방금 쓴 수행률 기록도 보임).
 * 운영 경로는 항상 replanLocked를 거침(잠금 트랜잭션 하나에서 읽어 일관된 스냅샷). 일반 Repository를 넘기면 조회가
 * 따로따로(병렬) 실행돼 같은 스냅샷이 보장되지 않으므로 테스트·조회 확인용으로만 씀.
 *
 * - completedUnitIds·completedTaskEnds(#96)는 실행 중 배정을 빼기 전의 전체 plan.tasks로 계산
 * - completedTaskEnds: task_id → 실제 완료 시각 (설계 정리 D2). 잔여율을 처음 0으로 만든 기록 기준으로 종료 세션 →
 *   연결 배정 종료 → 기록 시각 순 (listTaskCompletions). now와 구분 — 0%·70% 응답·타이머만 끝낸 과업에는 생기지 않음
 * - completedUnitIds: 첫 학습이 여러 블록(A1·A2)이면 모두 끝나야 완료. 추가 요청(F09)으로 만든 LEARN은 보강이라
 *   판단에서 뺌 (listSupplementalTaskIds, plan-math의 learnBasisByUnit)
 * - 실행 중 배정과 캘린더 바쁜 시간(#93, listCalendarBusy)은 busy로 넘겨 가용시간에서 뺌(스케줄러, 설계 정리 D1).
 *   실행 중 Task는 inProgressTasks로 선행조건에 남김
 */
export async function loadReplanInput(r: Repository | LockedRepository, ownerId: string, now: Date = new Date()): Promise<ReplanInput> {
  const nowIso = now.toISOString();
  const [plan, meta, windows, weekly, locked, completions, supplementalIds, calendarBusy] = await Promise.all([
    r.loadPlanData(ownerId),
    r.listTaskMeta(ownerId),
    r.listAvailability(ownerId),
    r.listWeeklyAvailability(ownerId),
    r.listLockedBlocks(ownerId, nowIso),
    r.listTaskCompletions(ownerId),
    r.listSupplementalTaskIds(ownerId),
    r.listCalendarBusy(ownerId),
  ]);
  const weeklyWindows = weekly.map(toSchedulerWeekly);
  const supplemental = new Set(supplementalIds);

  const lockedTaskIds = new Set(locked.map((b) => b.task_id));
  const tasks = plan.tasks.filter((t) => !lockedTaskIds.has(t.task_id));
  const metaById = new Map(meta.map((m) => [m.task_id, m]));
  const estimatedMinutes: Record<string, number> = {};
  for (const t of tasks) {
    const m = metaById.get(t.task_id);
    // 보조값이 없으면(저장소가 막으므로 정상 경로에서는 없음) 스케줄러 기본값을 씀
    if (m) estimatedMinutes[t.task_id] = remainingEstimate(m.estimated_minutes, t.remaining_percent);
  }

  const input: ScheduleInput = {
    now: nowIso,
    courses: plan.courses,
    units: plan.units,
    tasks,
    estimatedMinutes,
    completedTaskEnds: completedTaskEnds(plan.tasks, completions),
    inProgressTasks: plan.tasks.filter((t) => lockedTaskIds.has(t.task_id)),
    completedUnitIds: completedUnitIds(plan.tasks, supplemental),
    windows,
    weeklyWindows,
    // 실행 중 배정과 캘린더 일정(#93)이 겹치는 부분은 공부 가능 구간이 아님
    busy: [...locked, ...calendarBusy],
  };
  const availability = listAvailableWindows({ windows, weeklyWindows, courses: plan.courses }, nowIso);
  return { input, plan, meta, availability };
}

/**
 * 이미 소유자 잠금을 잡은 흐름(runExclusive 안)에서 쓰는 재계획. 다른 쓰기와 같은 트랜잭션으로 묶을 때 사용.
 * 핵심 충돌(#101): 스케줄러가 두 안을 돌려주면 그 쌍에 저장된 선택대로 한 안을 저장하고(없으면 기본안 options[0]),
 * 충돌 자체도 같은 트랜잭션에서 저장해 화면이 고를 수 있게 함 (applyCoreChoice).
 */
export async function replanLocked(r: LockedRepository, ownerId: string, now: Date = new Date()): Promise<ScheduleView> {
  const { input, plan, meta, availability } = await loadReplanInput(r, ownerId, now);
  const { chosen, conflict } = await applyCoreChoice(r, ownerId, schedule(input), input.now);

  const saved = await r.replaceSchedule(ownerId, { now: input.now, blocks: chosen.blocks, holds: chosen.unplaced });
  const savedConflict = await r.replaceCoreConflict(ownerId, conflict);
  // 같은 트랜잭션이라 방금 쓴 수행률 기록(하루 정리 등)도 보임. 지워진 앞으로의 배정에 붙었던 연결은 SET NULL로 빠짐
  const marks = await r.listReviewMarks(ownerId);
  return buildScheduleView({ now: input.now, plan, meta, availability, blocks: saved.blocks, holds: saved.holds, marks, conflict: savedConflict });
}

/**
 * 스케줄러 결과에서 저장할 배정안을 고름 (#101, 코드 — LLM 아님).
 * - 충돌이 없으면 결과 그대로, 저장할 충돌 없음(null → 이전 충돌 지움)
 * - 충돌이 있으면 그 두 과업 쌍(순서 무관)에 저장된 선택을 찾아 남길 과업이 배정된 안을 씀. 선택이 없거나 어느 안에도
 *   없으면 기본안(options[0] = 결과 그대로)과 chosen_task_id null
 * 구현 가정: 선택은 그 쌍이 다시 최종 동률일 때만 적용 — 상황이 바뀌어 스케줄러가 한쪽을 자동으로 정하면 따르지 않음(§9 우선조건이 먼저).
 */
async function applyCoreChoice(r: LockedRepository, ownerId: string, result: ScheduleResult, computedAt: string) {
  if (!result.conflict) return { chosen: result as SchedulePlan, conflict: null };
  const { taskIds, options } = result.conflict;
  const choice = await r.getCoreConflictChoice(ownerId, taskIds);
  const idx = choice ? options.findIndex((o) => o.blocks.some((b) => b.task_id === choice.kept_task_id)) : -1;
  const toPlan = (o: SchedulePlan): ConflictPlan => ({ blocks: o.blocks, holds: o.unplaced });
  return {
    chosen: idx >= 0 ? options[idx]! : (result as SchedulePlan),
    conflict: {
      task_ids: taskIds,
      options: [toPlan(options[0]), toPlan(options[1])] as [ConflictPlan, ConflictPlan],
      chosen_task_id: idx >= 0 ? choice!.kept_task_id : null,
      computed_at: computedAt,
    },
  };
}

/** 조회만 하므로 잠금 없음 (잠금 안에서 r로 불러도 됨) */
export async function getScheduleView(repo: Repository | LockedRepository, ownerId: string, now: Date = new Date()): Promise<ScheduleView> {
  const [plan, meta, windows, weekly, blocks, holds, marks, conflict] = await Promise.all([
    repo.loadPlanData(ownerId),
    repo.listTaskMeta(ownerId),
    repo.listAvailability(ownerId),
    repo.listWeeklyAvailability(ownerId),
    repo.listScheduleBlocks(ownerId),
    repo.listHoldCandidates(ownerId),
    repo.listReviewMarks(ownerId),
    repo.getCoreConflict(ownerId),
  ]);
  const nowIso = now.toISOString();
  const availability = listAvailableWindows({ windows, weeklyWindows: weekly.map(toSchedulerWeekly), courses: plan.courses }, nowIso);
  return buildScheduleView({ now: nowIso, plan, meta, availability, blocks, holds, marks, conflict });
}

// ───────────────────────── F11·F09 핵심 충돌 선택 (#101) ─────────────────────────

/** 화면이 들고 있는 충돌이 지금 충돌과 다름 (그사이 재계획으로 두 과업이 바뀌었거나 충돌이 사라짐) → 409 CONFLICT_STALE */
export class CoreConflictStaleError extends Error {
  readonly code = "CONFLICT_STALE";
  constructor() {
    super("선택할 충돌이 바뀌었거나 없어졌습니다. 일정을 다시 조회한 뒤 고르세요");
  }
}
/** 남길 과업이 충돌한 두 과업이 아님 → 400 NOT_IN_CONFLICT */
export class NotInConflictError extends Error {
  readonly code = "NOT_IN_CONFLICT";
  constructor(taskId: string) {
    super(`과업(${taskId})은 이 충돌의 두 과업이 아닙니다`);
  }
}

export interface CoreChoiceResult {
  conflict_id: string;
  keep_task_id: string;
  /** 재계획 결과 고른 안이 적용됐으면 true. 그사이 상황이 바뀌어 더는 동률이 아니면 false(선택은 저장돼 다음에 같은 충돌이 나면 적용) */
  applied: boolean;
  schedule: ScheduleView;
}

/**
 * 사용자가 고른 핵심 충돌 해결안을 현재 계획에 반영 (#101, F11·F09).
 * 선택(두 과업 쌍 → 남길 과업)을 저장하고 같은 잠금 트랜잭션에서 재계획 — 재계획은 저장된 선택대로 그 안의 배정·보류를 저장.
 * 보류된 쪽 과업은 지우지 않음(보류 ≠ 삭제): 잔여율·메모·실행 기록 그대로, 보류 후보로 남음.
 * - conflict_id가 지금 충돌과 다르면 409 CONFLICT_STALE (같은 두 과업의 충돌이 이어지면 ID가 유지되므로 같은 요청 재전송은 그대로 성공)
 * - 이미 고른 뒤 다른 안을 고르면 덮어씀
 * 구현 가정: 고른 순간의 미리보기(options)를 그대로 저장하지 않고 지금 시각으로 다시 계산 — 그사이 지난 시간에 배정하지 않음.
 * 구현 가정: 재계획이 실패하면 선택도 저장되지 않음(한 트랜잭션, #84).
 */
export async function chooseCoreConflictOption(
  repo: Repository,
  ownerId: string,
  input: { conflict_id: string; keep_task_id: string },
  now: Date = new Date(),
): Promise<CoreChoiceResult> {
  return repo.runExclusive(ownerId, async (r) => {
    const current = await r.getCoreConflict(ownerId);
    if (!current || current.conflict_id !== input.conflict_id) throw new CoreConflictStaleError();
    if (!current.task_ids.includes(input.keep_task_id)) throw new NotInConflictError(input.keep_task_id);
    await r.saveCoreConflictChoice(ownerId, current.task_ids, input.keep_task_id, now.toISOString());
    const view = await replanLocked(r, ownerId, now);
    return { conflict_id: current.conflict_id, keep_task_id: input.keep_task_id, applied: view.core_conflict?.chosen_task_id === input.keep_task_id, schedule: view };
  });
}

// ───────────────────────── F01 과목 수정·삭제 ─────────────────────────

/** 과목 수정·삭제 응답: 화면이 다시 조회하지 않고 갱신하도록 일정도 함께 돌려줌 */
export interface CourseChangeResult {
  course: Course;
  replanned: boolean;
  schedule: ScheduleView;
}

/**
 * 과목 수정 → 필요하면 재계획 (§4.5 재계획 트리거).
 * 구현 가정(§11 재계획 트리거 세부): 시험일·중요도 값이 실제로 바뀌었고 그 과목에 블록이 있을 때만 재계획.
 *  - 시험일은 배정 기한(§8.3.2, 스케줄러는 시험일 0시 UTC 전까지만 배치), 중요도는 배치 순서라 바뀌면 남은 계획을 다시 계산
 *  - 이름은 스케줄러 입력이 아니어서 재계획하지 않음 → 배정 ID 그대로 (§4.5 "메모만 수정"과 같은 원칙)
 *  - 같은 값으로 다시 보내거나 블록이 없는 과목이면 재계획하지 않음 (재계획은 앞으로의 배정 ID를 모두 바꿈)
 * 구현 가정: 수정과 재계획은 한 잠금 트랜잭션(#84) — 재계획이 실패하면 수정도 롤백되어 그대로 다시 요청하면 됨.
 */
export async function updateCourseAndReplan(
  repo: Repository,
  ownerId: string,
  courseId: string,
  patch: CourseUpdate,
  now: Date = new Date(),
): Promise<CourseChangeResult> {
  return repo.runExclusive(ownerId, async (r) => {
    const { before, course } = await r.updateCourse(ownerId, courseId, patch);
    const affectsPlan = before.exam_date !== course.exam_date || before.priority_level !== course.priority_level;
    const replanned = affectsPlan && (await r.courseHasTasks(ownerId, courseId));
    const schedule = replanned ? await replanLocked(r, ownerId, now) : await getScheduleView(r, ownerId, now);
    return { course, replanned, schedule };
  });
}

/**
 * 과목 삭제. 구현 가정(이슈 #80 제안): 블록·실행 기록이 없는 과목만 지움 (repo.deleteCourse, 아니면 409).
 * 지울 수 있는 과목에는 블록이 없어 배정·보류 후보도 없으므로 재계획하지 않음 — 재계획하면 다른 과목의
 * 앞으로의 배정 ID만 바뀜. 응답 형식은 수정과 맞추고 replanned는 항상 false.
 * 학습범위가 없는 과목을 지우면 최초 계획(POST /api/plan)의 "학습범위가 없는 과목" 409가 풀림 (#77 보류 항목).
 */
export async function deleteCourse(repo: Repository, ownerId: string, courseId: string, now: Date = new Date()): Promise<CourseChangeResult> {
  return repo.runExclusive(ownerId, async (r) => {
    const course = await r.deleteCourse(ownerId, courseId);
    return { course, replanned: false, schedule: await getScheduleView(r, ownerId, now) };
  });
}

// ───────────────────────── F02·F03 외부 AI 텍스트 ─────────────────────────

export const PROBLEM_LIST_REMOVED_WARNING = "이전 문제 목록은 옛 단원에 연결돼 있어 함께 지웠습니다. 문제 목록을 다시 제출하세요";
export const EMPTY_RESULT_KEPT_WARNING = "해석 결과가 비어 있어 기존 자료를 그대로 두었습니다";

export interface SourceSubmitResult {
  source_id: string;
  kind: ExternalSourceKind;
  /** 실라버스·짭라버스 */
  chapters?: Chapter[];
  units?: StudyUnit[];
  /** 문제 목록 */
  problemSets?: ProblemSet[];
  questions?: QuestionItem[];
  warnings: string[];
  /** 교체로 지운 그 과목의 이전 해석 결과 수 (처음 제출이면 모두 0) */
  removed: SourceRemovedCounts;
}

/**
 * 원문을 보관하고, 에이전트(검증 래퍼)로 3·4번 스키마로 해석해 저장합니다 (F02·F03).
 *
 * 같은 과목+종류(실라버스·짭라버스는 한 단위 / 문제 목록)를 다시 내면 더하지 않고 교체합니다 (#83):
 *  - 실라버스 계열: 그 과목의 챕터·단원과, 옛 단원에 묶인 문제 자료·문항까지 지우고 새 결과 저장 (경고로 알림)
 *  - 문제 목록: 그 과목의 문제 자료·문항만 교체 (단원은 그대로)
 *  - 지울 것이 있는데 그 과목에 실행 기록·블록이 있으면 409(COURSE_HAS_RECORDS → COURSE_HAS_BLOCKS 순, #80과 같은 판정).
 *    지울 것이 없으면(처음 제출, 계획 후 문제 목록 첫 제출) 지금처럼 더함
 *  - 원문은 지우지 않음. 저장 시점은 지금과 같음(잠금 밖 사전 확인 뒤·LLM 전, 잠금 없음) — LLM 실패·잠금 안 409여도 남음
 *
 * 동시성(#84, buildInitialPlan과 같은 재확인 패턴): ① 과목·교체 가능 여부를 잠금 밖에서 빠르게 확인(LLM 비용 전에 실패)
 * ② LLM은 잠금 밖 ③ repo.replaceCourseSource가 소유자 잠금 안에서 404·409·validatePlanData를 최신 상태로 다시 확인하고 교체.
 * 구현 가정: 같은 과목 동시 재제출은 병합하지 않고 직렬화 — 나중에 커밋한 결과가 이김.
 * 지울 수 있는 과목엔 블록이 없으므로 재계획하지 않음.
 */
export async function submitExternalSource(
  repo: Repository,
  agent: SwanAgent,
  ownerId: string,
  input: { course_id: string; kind: ExternalSourceKind; text: string },
): Promise<SourceSubmitResult> {
  const { course, ctx } = await prepareSourceReplacement(repo, ownerId, input.course_id, input.kind);
  const source_id = await repo.saveExternalSource(ownerId, course.course_id, input.kind, input.text);

  if (input.kind === "RECALL_PROBLEM_LIST") {
    const out = await agent.parseProblemList(course, input.text, ctx);
    const res = await repo.replaceCourseSource(ownerId, course.course_id, { kind: input.kind, problemSets: out.problemSets, questions: out.questions });
    return {
      source_id,
      kind: input.kind,
      problemSets: out.problemSets,
      questions: out.questions,
      warnings: [...out.warnings, ...(res.kept_existing ? [EMPTY_RESULT_KEPT_WARNING] : [])],
      removed: res.removed,
    };
  }
  const out = await agent.parseSyllabus(course, input.kind, input.text, ctx);
  return saveSyllabusResult(repo, ownerId, course, input.kind, source_id, out);
}

/**
 * 실제 실라버스 파일 업로드 (F02, #168): 서비스 LLM이 파일(PDF·이미지)·텍스트를 직접 읽음(agent.readSyllabus).
 * 교체·동시성·원문 보관 시점은 submitExternalSource의 SYLLABUS와 같음(같은 과목의 실라버스 계열을 교체).
 * 구현 가정: 원본은 파일 이름·형식·크기·SHA-256과 텍스트·시험범위만 보관하고 파일 내용은 저장하지 않음 (repo.saveSyllabusUpload).
 * 형식·개수·크기 제한은 라우트가 먼저 거르고, 에이전트 검증 래퍼도 같은 한도(SYLLABUS_INPUT_LIMITS)로 AgentInputError를 냄.
 */
export async function submitSyllabusUpload(
  repo: Repository,
  agent: SwanAgent,
  ownerId: string,
  input: { course_id: string } & ReadSyllabusInput,
): Promise<SourceSubmitResult> {
  const { course, ctx } = await prepareSourceReplacement(repo, ownerId, input.course_id, "SYLLABUS");
  const source_id = await repo.saveSyllabusUpload(ownerId, course.course_id, {
    files: input.files.map((f) => ({
      name: f.name,
      mime_type: f.mime_type,
      size_bytes: f.data.byteLength,
      sha256: createHash("sha256").update(f.data).digest("hex"),
    })),
    text: input.text,
    exam_scope: input.exam_scope,
  });
  const out = await agent.readSyllabus(course, { files: input.files, text: input.text, exam_scope: input.exam_scope }, ctx);
  return saveSyllabusResult(repo, ownerId, course, "SYLLABUS", source_id, out);
}

/**
 * 자료 제출 공통 ① (잠금 밖 빠른 확인): 과목 확인, 교체할 것이 있으면 교체 가능 여부(409) 확인.
 * 에이전트에는 교체될 행을 뺀 맥락을 넘김 — 검증 래퍼의 (ctx + 결과) 검증과 mock의 display_order 이어 붙이기가
 * 지워질 옛 단원·문항을 기준으로 하지 않게 함. 다른 과목 데이터는 참조 맥락으로 그대로.
 */
async function prepareSourceReplacement(repo: Repository, ownerId: string, courseId: string, kind: ExternalSourceKind) {
  const course = await repo.getCourse(ownerId, courseId);
  const plan = await repo.loadPlanData(ownerId);
  const { removed, kept } = splitForReplacement(plan, course.course_id, kind);
  if (hasReplacementTargets(removed)) assertSourceReplaceable(await repo.courseActivity(ownerId, course.course_id));
  return { course, ctx: contextOf(kept) };
}

/** 자료 제출 공통 ③: 실라버스 계열 해석 결과를 잠금 안에서 교체 저장하고 응답을 만듦 (텍스트·파일 공용) */
async function saveSyllabusResult(
  repo: Repository,
  ownerId: string,
  course: Course,
  kind: Exclude<ExternalSourceKind, "RECALL_PROBLEM_LIST">,
  source_id: string,
  out: ParseSyllabusResult,
): Promise<SourceSubmitResult> {
  const res = await repo.replaceCourseSource(ownerId, course.course_id, { kind, chapters: out.chapters, units: out.units });
  return {
    source_id,
    kind,
    chapters: out.chapters,
    units: out.units,
    warnings: [
      ...out.warnings,
      ...(res.removed.problem_sets > 0 ? [PROBLEM_LIST_REMOVED_WARNING] : []),
      ...(res.kept_existing ? [EMPTY_RESULT_KEPT_WARNING] : []),
    ],
    removed: res.removed,
  };
}

// ───────────────────────── F04 최초 계획 ─────────────────────────

/**
 * 최초 블록 구성(LLM) → 저장 → 재계획(코드).
 * 구현 가정: 최초 계획은 과목당 한 번 — 이미 블록이 있는 과목은 대상이 아님 (추가 학습은 F09 경로).
 * course_ids가 없으면 블록이 아직 없는 모든 과목이 대상.
 *
 * 동시성(#71): ① 대상 확인과 ② LLM 호출은 잠금 밖(빠른 실패, LLM이 다른 요청을 막지 않게).
 * ③ 잠금 안에서 최신 계획을 다시 읽어 대상 과목이 그사이 사라졌거나(404) 계획이 생겼으면(409) 저장하지 않고,
 * 아니면 저장과 재계획을 한 트랜잭션으로 → 동시에 두 번 와도 블록은 한 벌, 재계획이 실패하면 블록도 저장되지 않음.
 * 구현 가정: request_id가 없어 재전송을 구분할 수 없으므로 실패 후 다시 요청하면 LLM을 다시 부름.
 *
 * 학습 강도(#113): options.intensity를 대상 과목 전체의 에이전트 입력으로 그대로 넘김, 생략하면 DEFAULT_STUDY_INTENSITY.
 * 구현 가정(#109 결정 전): 요청 한 번에 하나, 저장하지 않음(재계획·추가 요청에는 쓰지 않음). 과목 중요도와 별개.
 * 허용하지 않은 값은 라우트의 zod 검증(400 VALIDATION)과 에이전트 래퍼(400 AGENT_INPUT)가 막음.
 */
export async function buildInitialPlan(
  repo: Repository,
  agent: SwanAgent,
  ownerId: string,
  courseIds: string[] | undefined,
  now: Date = new Date(),
  options: { intensity?: StudyIntensity } = {},
): Promise<ScheduleView> {
  const plan = await repo.loadPlanData(ownerId);
  const targets = pickInitialTargets(plan, courseIds);

  // 에이전트에는 대상 과목의 데이터만 넘깁니다
  const ids = new Set(targets.map((c) => c.course_id));
  const ctx = contextForCourses(plan, targets);

  const courseOfChapter = new Map(ctx.chapters.map((c) => [c.chapter_id, c.course_id]));
  const scoped = new Set(ctx.units.map((u) => courseOfChapter.get(u.chapter_id)));
  const noScope = targets.filter((c) => !scoped.has(c.course_id));
  if (noScope.length > 0) {
    throw new ConflictError(`학습범위가 없는 과목이 있습니다: ${noScope.map((c) => c.name).join(", ")}. 실라버스(또는 짭라버스) 텍스트를 먼저 제출하세요`);
  }

  const out = await agent.buildInitialTasks(ctx, { intensity: options.intensity ?? DEFAULT_STUDY_INTENSITY });

  return repo.runExclusive(ownerId, async (r) => {
    // LLM을 기다리는 사이 같은 과목의 최초 계획이 먼저 저장됐을 수 있으므로 최신 상태로 다시 확인
    pickInitialTargets(await r.loadPlanData(ownerId), [...ids]);
    // 학습범위가 그사이 바뀌어 옛 단원을 가리키면 savePlanAdditions의 validatePlanData가 거부(422)
    await r.savePlanAdditions(ownerId, { tasks: out.tasks, taskMeta: out.meta });
    return replanLocked(r, ownerId, now);
  });
}

/** 최초 계획 대상 과목: 지정한 과목은 존재(404)·계획 없음(409)을 확인, 없으면 계획 없는 모든 과목 */
function pickInitialTargets(plan: PlanData, courseIds: string[] | undefined): Course[] {
  const planned = new Set(plan.tasks.map((t) => t.course_id));
  let targets: Course[];
  if (courseIds && courseIds.length > 0) {
    targets = [...new Set(courseIds)].map((id) => {
      const c = plan.courses.find((x) => x.course_id === id);
      if (!c) throw new NotFoundError(`과목(${id})을 찾을 수 없습니다`);
      if (planned.has(id)) throw new ConflictError(`과목(${c.name})에는 이미 계획이 있습니다. 추가 학습은 추가 요청으로 하세요`);
      return c;
    });
  } else {
    targets = plan.courses.filter((c) => !planned.has(c.course_id));
  }
  if (targets.length === 0) throw new ConflictError("계획을 새로 만들 과목이 없습니다 (과목을 먼저 등록하거나, 이미 계획이 있습니다)");
  return targets;
}

// ───────────────────────── F09 추가 블록 요청 ─────────────────────────

/** 구현 가정(§11 추가 요청 통제, 이슈 #82 제안): 한 요청으로 만드는 새 블록 최대 10개. 텍스트 상한은 db의 EXTRA_TEXT_MAX(2,000자) */
export const EXTRA_MAX_NEW_TASKS = 10;
/** 구현 가정(이슈 #82 제안): 에이전트가 새 블록을 하나도 만들지 않으면 200 + 이 문구 */
export const EXTRA_EMPTY_MESSAGE = "추가할 블록이 없습니다";

/** 에이전트 출력이 추가 요청 상한을 넘음 → 422 EXTRA_LIMIT, 아무것도 저장하지 않음 */
export class ExtraRequestLimitError extends Error {
  constructor(
    public readonly count: number,
    public readonly max: number = EXTRA_MAX_NEW_TASKS,
  ) {
    super(`한 번의 추가 요청으로 만들 수 있는 블록은 최대 ${max}개입니다 (에이전트 출력 ${count}개). 요청을 나눠 보내세요`);
  }
}

export interface ExtraRequestResult {
  request_id: string;
  /** 같은 request_id 재전송이면 true (에이전트 재호출·저장·재계획 없음) */
  duplicate: boolean;
  /** 빈 결과면 EXTRA_EMPTY_MESSAGE, 아니면 null */
  message: string | null;
  /** 이번 요청으로 만든 블록과 지금 상태(배정·보류 후보) — 생성 순서 그대로 */
  added: AddedTask[];
  schedule: ScheduleView;
}

/** 실패 기록용 진단 코드 (응답 형식은 toErrorResponse가 따로 정함) */
function extraErrorCode(e: unknown): string {
  if (e instanceof AgentOutputError) return "AGENT_OUTPUT";
  if (e instanceof AgentInputError) return "AGENT_INPUT";
  if (e instanceof ExtraRequestLimitError) return "EXTRA_LIMIT";
  if (e instanceof PlanValidationError) return "PLAN_VALIDATION";
  if (e instanceof LockTimeoutError) return "LOCK_TIMEOUT";
  if (e instanceof NotFoundError) return "NOT_FOUND";
  if (e instanceof ConflictError) return "CONFLICT";
  return "INTERNAL";
}

/** 저장된 요청 기록 + 현재 일정으로 응답을 만듦 (조회만, 재계획 없음). 잠금 안이면 r로 부름 */
async function extraResponse(
  repo: Repository | LockedRepository,
  ownerId: string,
  record: Pick<ExtraRequestRecord, "request_id" | "task_ids">,
  duplicate: boolean,
  now: Date,
  view?: ScheduleView,
): Promise<ExtraRequestResult> {
  const [plan, meta, schedule] = await Promise.all([
    repo.loadPlanData(ownerId),
    repo.listTaskMeta(ownerId),
    view ? Promise.resolve(view) : getScheduleView(repo, ownerId, now),
  ]);
  return {
    request_id: record.request_id,
    duplicate,
    message: record.task_ids.length === 0 ? EXTRA_EMPTY_MESSAGE : null,
    added: describeAddedTasks(record.task_ids, schedule, summarizeTasks(plan, meta)),
    schedule,
  };
}

/**
 * 추가 대상 과목: 지정하면 존재(404)·최초 계획 있음(409)을 확인, 없으면 최초 계획이 있는 모든 과목(하나도 없으면 409).
 * 구현 가정: 최초 계획(Task)이 있는 과목만 — 계획 전에 추가 블록이 생기면 그 과목의 최초 계획(F04, 과목당 한 번)이 409로 막힘.
 */
function pickExtraTargets(plan: PlanData, courseId: string | null): Course[] {
  const planned = new Set(plan.tasks.map((t) => t.course_id));
  if (courseId) {
    const c = plan.courses.find((x) => x.course_id === courseId);
    if (!c) throw new NotFoundError(`과목(${courseId})을 찾을 수 없습니다`);
    if (!planned.has(courseId)) throw new ConflictError(`과목(${c.name})에는 아직 최초 계획이 없습니다. 최초 계획을 먼저 만드세요`);
    return [c];
  }
  const targets = plan.courses.filter((c) => planned.has(c.course_id));
  if (targets.length === 0) throw new ConflictError("최초 계획이 있는 과목이 없습니다. 최초 계획을 먼저 만드세요");
  return targets;
}

/**
 * 추가 블록 요청 (F09, #82): 새 블록 구성(LLM) → 저장 → 재계획(코드, §4.5 트리거 "새 블록 추가").
 * 기존 블록의 잔여율·메모·실행 기록은 바꾸지 않음(삽입만 하는 savePlanAdditions, 래퍼의 NOT_FRESH가 새 블록 잔여 100·메모 null 강제).
 * 새 블록도 같은 시간 제약(60분·10% 여유·지난 시간 제외)으로 스케줄러가 배치하고, 자리가 없으면 보류 후보(정상 응답, §9-9).
 *
 * 같은 request_id(사용자별) 재전송은 extra_request 기록으로 판정 — 에이전트를 다시 부르지 않음:
 *  완료(빈 결과 포함) → 처음 만든 task_ids + 현재 일정(duplicate) / 처리 중 → 409 REQUEST_IN_PROGRESS /
 *  실패 → 다시 시도(attempt + 1) / 내용이 다름 → 409 REQUEST_ID_REUSED
 *
 * 동시성(#84): ①~③ 확인과 ⑤ LLM은 잠금 밖. ⑦ 잠금 안에서 기록이 아직 내 시도(PENDING·attempt)인지 다시 확인하고,
 * 블록 저장(최신 계획 기준 validatePlanData 재확인) + 완료 표시 + 재계획을 한 트랜잭션으로 — 하나라도 실패하면 모두 롤백.
 * 구현 가정: 같은 사용자의 다른 request_id 동시 요청은 병합하지 않고 잠금 순서대로, 늦은 쪽이 검증에 걸리면(같은 차수 등) 422.
 * 실패하면 아무것도 저장하지 않았으므로 같은 request_id로 다시 보내면 최신 계획으로 다시 만듦.
 */
export async function requestExtraBlocks(
  repo: Repository,
  agent: SwanAgent,
  ownerId: string,
  body: ExtraRequestInput,
  now: Date = new Date(),
): Promise<ExtraRequestResult> {
  // ① 입력 검증 (라우트 밖에서 불려도)
  const input = ExtraRequestInput.parse(body);

  // ② 빠른 재사용: 완료된 요청이면 에이전트·잠금 없이 결과 반환 (PENDING·FAILED는 ④가 판정)
  const prev = await repo.getExtraRequest(ownerId, input.request_id);
  if (prev) {
    assertSameExtraRequest(prev, input);
    if (prev.status === "COMPLETED") return extraResponse(repo, ownerId, prev, true, now);
  }

  // ③ 사전 확인 (LLM 비용 전에 실패, 기록을 만들지 않음)
  const plan = await repo.loadPlanData(ownerId);
  const targets = pickExtraTargets(plan, input.course_id);
  const targetIds = new Set(targets.map((c) => c.course_id));

  // ④ 접수 (같은 사용자의 접수는 잠금으로 직렬화)
  const claim = await repo.claimExtraRequest(ownerId, input, now.toISOString());
  if (claim.state === "COMPLETED") return extraResponse(repo, ownerId, claim.record, true, now);
  const { attempt } = claim;

  // 이후 실패는 모두 실패 표시(best-effort) 후 다시 던짐 — catch는 runExclusive 콜백 밖이어야 함
  // (콜백 안에서는 바깥 repo를 쓸 수 없고, 롤백될 트랜잭션에 쓴 FAILED는 남지 않음)
  try {
    // ⑤ LLM (잠금 밖): 대상 과목의 맥락과 기존 블록만
    const ctx = contextForCourses(plan, targets);
    const existing = plan.tasks.filter((t) => targetIds.has(t.course_id));
    const out = await agent.buildExtraTasks(ctx, existing, input.text);

    // ⑥ 코드 상한·소속 검사 (저장 전)
    if (out.tasks.length > EXTRA_MAX_NEW_TASKS) throw new ExtraRequestLimitError(out.tasks.length);
    if (input.course_id) {
      // 안전장치: 좁힌 맥락 때문에 보통은 래퍼의 validatePlanData(MISSING_REF)가 먼저 거름
      const wrong = out.tasks.filter((t) => t.course_id !== input.course_id);
      if (wrong.length > 0) {
        throw new AgentOutputError(
          "buildExtraTasks",
          wrong.map((t) => ({ code: "WRONG_COURSE" as const, id: t.task_id, message: `요청한 과목이 아닌 과목(${t.course_id})의 블록입니다` })),
        );
      }
    }

    // ⑦ 잠금 안: 최신 상태로 다시 확인 → 저장 + 완료 표시 + 재계획 (한 트랜잭션)
    return await repo.runExclusive(ownerId, async (r) => {
      const row = await r.getExtraRequest(ownerId, input.request_id);
      // LLM을 기다리는 사이 데모 초기화로 기록이 지워짐 → 저장하지 않음
      if (!row) throw new ConflictError("추가 요청 기록이 지워졌습니다 (데모 초기화 등). 새 요청으로 다시 보내세요");
      // 임대 만료로 이어받은 다른 시도가 먼저 끝냄 → 이번 결과는 버리고 그 결과를 돌려줌
      if (row.status === "COMPLETED") return extraResponse(r, ownerId, row, true, now);
      if (row.status !== "PENDING" || row.attempt !== attempt) {
        throw new ConflictError("다른 시도가 이 추가 요청을 이어받았습니다. 같은 요청 ID로 다시 보내면 결과를 받습니다");
      }

      if (out.tasks.length === 0) {
        // 새 블록 없음 = 재계획 트리거 아님 → 배정 ID 그대로
        const done = await r.completeExtraRequest(ownerId, input.request_id, attempt, [], now.toISOString());
        return extraResponse(r, ownerId, done, false, now);
      }
      // 최신 계획 기준 validatePlanData 재확인 — 그사이 같은 차수가 생겼으면 PlanValidationError(422)
      await r.savePlanAdditions(ownerId, { tasks: out.tasks, taskMeta: out.meta });
      const done = await r.completeExtraRequest(ownerId, input.request_id, attempt, out.tasks.map((t) => t.task_id), now.toISOString());
      const view = await replanLocked(r, ownerId, now);
      return extraResponse(r, ownerId, done, false, now, view);
    });
  } catch (e) {
    await repo.failExtraRequest(ownerId, input.request_id, attempt, extraErrorCode(e)).catch(() => {});
    throw e;
  }
}

// ───────────────────────── F07 수행률 ─────────────────────────

/**
 * 수행률 응답 적용(코드, applyProgress) → 재계획 (§4.5 트리거 "태스크 종료").
 * 같은 request_id 재전송은 한 번만 적용하고(duplicate: true) 잔여율·기록은 그대로지만, 재계획은 다시 합니다 —
 * 앞 요청이 수행률만 저장하고 재계획에서 실패했을 수 있음(#74). 재계획은 코드라 다시 해도 결과가 같음.
 * 구현 가정: 수행률 확정과 재계획은 별도 트랜잭션 — 재계획이 실패해도 사용자의 명시적 수행 응답은 잃지 않음.
 * 두 단계 모두 소유자 잠금 안(submitProgress가 스스로 잠금)이라, 재전송은 항상 앞 요청이 끝난 뒤 수행률이 반영된 상태에서 재계획.
 */
export async function submitProgressAndReplan(repo: Repository, ownerId: string, submission: ProgressSubmission, now: Date = new Date()) {
  const result = await repo.submitProgress(ownerId, submission);
  const scheduleView = await replan(repo, ownerId, now);
  return { ...result, schedule: scheduleView };
}

// ───────────────────────── F07·§4.7 하루 정리 (#88) ─────────────────────────

export interface ReviewResponse {
  request_id: string;
  /** 같은 request_id·같은 내용 재전송이면 true (적용·재계획 없음, schedule은 현재 조회) */
  duplicate: boolean;
  /** 요청 순서. review_status는 이 기록으로 본 그 배정의 상태 (0% → CONFIRMED_ZERO, 양수 → RECORDED) */
  items: { block_id: string; task_id: string; review_status: ReviewStatus; record: ProgressRecord }[];
  schedule: ScheduleView;
}

/**
 * 하루 정리: 지난 배정 여러 건의 명시적 수행률(안 했으면 0%)을 한 번에 적용(코드, recordProgress) → 재계획 한 번(§4.5 "전날 미처리 과업 정리").
 * 0% 항목의 블록은 잔여율 그대로(완료 아님) 앞으로의 가용시간에 다시 배치되고(지난 구간 재사용 없음 — 스케줄러가 now로 자름),
 * 자리가 없으면 보류 후보(보류 ≠ 삭제).
 * 구현 가정: 미응답 자동 0%·다음 날 잠금·알림 강제는 하지 않음 (§11 하루 정리 UX 미정) — 응답하지 않은 지난 배정은 UNRECORDED로 남음.
 * 구현 가정: 저장 + 재계획을 한 잠금 트랜잭션(#84) — 재계획이 실패하면 정리도 롤백되어 같은 request_id로 다시 보내면 처음부터 적용.
 * 단건 수행률(submitProgressAndReplan, #74)은 별도 트랜잭션이지만, 여기서는 여러 항목 + 재계획 한 번을 원자적으로 묶고
 * 재전송(duplicate)은 앞 요청이 재계획까지 커밋했으므로 재계획 없이 현재 일정만 돌려줌.
 */
export async function submitDailyReview(repo: Repository, ownerId: string, input: ReviewInput, now: Date = new Date()): Promise<ReviewResponse> {
  return repo.runExclusive(ownerId, async (r) => {
    const res = await r.submitReview(ownerId, input, now.toISOString());
    const schedule = res.duplicate ? await getScheduleView(r, ownerId, now) : await replanLocked(r, ownerId, now);
    return {
      request_id: res.request_id,
      duplicate: res.duplicate,
      items: res.items.map((i) => ({ ...i, review_status: reviewStatusOf([i.record.progress_percent]) })),
      schedule,
    };
  });
}

// ───────────────────────── 가용시간 ─────────────────────────

/**
 * 가용시간(날짜 구간) 교체 → 재계획 (§4.5 트리거 "캘린더 일정 변경").
 * 구현 가정: 저장과 재계획을 한 트랜잭션으로 — 재계획이 실패하면 가용시간도 바뀌지 않아 그대로 다시 요청하면 됨.
 * 구현 가정(설계 정리 D1): 날짜 구간과 요일 패턴은 둘 중 하나만 쓰는 입력 방식 — 날짜 구간을 저장하면 요일 패턴을 비움
 *   (PUT 한 번이 사용자의 가용시간 전체를 바꾸는 규칙 유지).
 */
export async function saveAvailabilityAndReplan(
  repo: Repository,
  ownerId: string,
  windows: WindowInput[],
  now: Date = new Date(),
): Promise<{ windows: AvailabilityWindow[]; schedule: ScheduleView }> {
  return repo.runExclusive(ownerId, async (r) => {
    const saved = await r.replaceAvailability(ownerId, windows);
    await r.replaceWeeklyAvailability(ownerId, []);
    return { windows: saved, schedule: await replanLocked(r, ownerId, now) };
  });
}

/**
 * 요일별 가용시간(주간 패턴) 교체 → 재계획 (F01 시간 조건, #92, 설계 정리 D1).
 * 패턴을 그대로 저장하고, 날짜로 펼치는 일은 재계획 때마다 스케줄러가 함(weeklyWindows: 어제 ~ 마지막 시험일).
 * 그래서 과목 추가·시험일 변경 뒤에도 다음 재계획이 새 기간으로 펼침. 지난 시간은 스케줄러가 now로 자름(§9-11).
 * weekly: []는 가용시간 비우기.
 * 구현 가정: 날짜 구간 직접 입력과 섞지 않음 — 요일 패턴을 저장하면 날짜 구간을 비움 (saveAvailabilityAndReplan과 대칭).
 * 구현 가정: 저장+재계획 한 트랜잭션(#84).
 * 응답 windows는 화면용으로 펼친 결과(스케줄러 listAvailableWindows, 실행 중 배정·캘린더 일정은 빼지 않음).
 */
export async function saveWeeklyAvailabilityAndReplan(
  repo: Repository,
  ownerId: string,
  slots: WeeklySlot[],
  now: Date = new Date(),
): Promise<{ weekly: WeeklySlot[]; windows: TimeRange[]; schedule: ScheduleView }> {
  return repo.runExclusive(ownerId, async (r) => {
    const saved = await r.replaceWeeklyAvailability(ownerId, slots.map(toStoredSlot));
    await r.replaceAvailability(ownerId, []);
    const schedule = await replanLocked(r, ownerId, now);
    return { weekly: saved.map(fromStoredSlot), windows: schedule.windows, schedule };
  });
}

/**
 * 캘린더 바쁜 시간 교체 → 재계획 (#93, §4.5 트리거 "캘린더 일정 변경").
 * 연동한 캘린더를 다시 읽은 결과로 통째로 바꾸고(바뀐·취소된 일정 반영), 재계획 때 스케줄러 입력 busy로 넘겨 가용시간에서 뺌(loadReplanInput, 설계 정리 D1).
 * 사용자가 입력한 가용시간(PUT /api/availability)은 그대로 — 둘은 따로 저장되고 재계획 때만 합쳐짐.
 * 구현 가정: 저장과 재계획을 한 잠금 트랜잭션(#84) — 재계획이 실패하면 바쁜 시간도 바뀌지 않음.
 * 구현 가정: 바쁜 시간이 같아도 재계획함 (가용시간 저장과 같은 규칙, 배정 ID는 바뀜).
 * TODO(백엔드 파트): 서버가 Google Calendar FreeBusy를 직접 읽는 경로는 #6(연동 여부)·#87(사용자 구분) 뒤 —
 *   읽은 결과를 이 함수로 넘기면 됨. 읽을 캘린더·갱신 시점(연동 직후·시간표 열기·계획 생성 직전 등)도 그때 정함.
 */
export async function saveCalendarBusyAndReplan(
  repo: Repository,
  ownerId: string,
  intervals: WindowInput[],
  now: Date = new Date(),
): Promise<{ busy: CalendarBusyInterval[]; schedule: ScheduleView }> {
  return repo.runExclusive(ownerId, async (r) => {
    const busy = await r.replaceCalendarBusy(ownerId, intervals);
    return { busy, schedule: await replanLocked(r, ownerId, now) };
  });
}

/**
 * 메모만 수정 — 수행률 기록·잔여율·배정·보류 후보·재계획 모두 그대로 (§4.5, §10.2 "메모만 수정").
 * 실행 중 세션과 무관하게 수정 가능. 한 행 갱신이라 의도적으로 runExclusive 밖(#84) — 메모 저장이 재계획 대기열 뒤에서 409를 받지 않게.
 */
export async function updateTaskNote(repo: Repository, ownerId: string, taskId: string, input: ResumeNoteUpdate): Promise<{ task: Task }> {
  return { task: await repo.updateResumeNote(ownerId, taskId, input.note) };
}

// ───────────────────────── S04 과업 상세 ─────────────────────────

export async function getTaskDetail(repo: Repository, ownerId: string, taskId: string, now: Date = new Date()) {
  const plan = await repo.loadPlanData(ownerId);
  const task = plan.tasks.find((t) => t.task_id === taskId);
  if (!task) throw new NotFoundError(`블록(${taskId})을 찾을 수 없습니다`);
  const [meta, session, records, totals, blocks, holds] = await Promise.all([
    repo.listTaskMeta(ownerId),
    repo.getActiveSession(ownerId, taskId),
    repo.listProgressRecords(ownerId, taskId),
    repo.sessionTotals(ownerId),
    repo.listScheduleBlocks(ownerId),
    repo.listHoldCandidates(ownerId),
  ]);
  const hold = holds.find((h) => h.task_id === taskId);
  return {
    task,
    course: plan.courses.find((c) => c.course_id === task.course_id)!,
    meta: meta.find((m) => m.task_id === taskId) ?? null,
    scope_labels: scopeLabels(task, plan),
    blocks: blocks.filter((b) => b.task_id === taskId),
    hold: hold ? { reason: hold.reason } : null,
    // 진행 중 세션은 지금까지의 실제 학습시간(정지 시간 제외)을 함께 돌려줌
    active_session: session ? { ...session, active_seconds_now: computeActiveSeconds(session.events, now.toISOString()) } : null,
    progress_records: records satisfies ProgressRecord[],
    /** 종료된 세션의 실제 학습시간 합(초). 수행률과 별개 (§9-2) */
    total_active_seconds: totals[taskId] ?? 0,
  };
}

// ───────────────────────── S03 전체 과업 ─────────────────────────

export async function getOverview(repo: Repository, ownerId: string, now: Date = new Date()) {
  const [plan, meta, blocks, holds, activeSeconds] = await Promise.all([
    repo.loadPlanData(ownerId),
    repo.listTaskMeta(ownerId),
    repo.listScheduleBlocks(ownerId),
    repo.listHoldCandidates(ownerId),
    repo.sessionTotals(ownerId),
  ]);
  return buildOverview({ now: now.toISOString(), plan, meta, blocks, holds, activeSeconds });
}
