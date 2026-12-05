/**
 * 계획·재계획·조회 서비스 (백엔드)
 *
 * - LLM(에이전트)은 외부 AI 텍스트 해석(F02·F03, 실제 실라버스 파일 직접 해석 #168 포함)·최초 블록 구성(F04)에서만
 *   부릅니다. 사용자 추가 요청(F09 새 과업 추가)은 결정 #172로 뺐고, 재계획은 코드로 유지합니다.
 *   같은 과목+종류의 자료를 다시 내면 교체(#83, submitExternalSource) — 교체·판정은 코드.
 * - 하루 정리(#88, submitDailyReview): 지난 배정마다 명시적 수행률을 recordProgress로 적용 + 재계획 한 번 (LLM 없음).
 * - 재배정·보류 후보·시간 배치는 @swan/scheduler(코드), 수행률은 repo.submitProgress(applyProgress)만 씁니다.
 * - 저장소와 에이전트를 인자로 받아 테스트에서 테스트 DB·결정적 ID를 쓸 수 있게 합니다.
 * - 동시성(#84): 여러 단계를 읽고 쓰는 서비스는 repo.runExclusive 안에서 넘겨받은 r만 씁니다.
 *   잠금 안에서 재계획은 replanLocked(r, ownerId, trigger) — trigger는 재계획 이력(#238)에 남는 호출 경로. LLM 호출은 잠금 밖(결과는 잠금 안에서 최신 상태로 다시 확인한 뒤 저장).
 *   구현 가정: 같은 사용자의 동시 요청은 병합하지 않고 직렬화 (§11 "중복 호출 병합" 미정) — 재계획은 코드라
 *   결정적이어서 순서대로 다시 해도 결과가 같음.
 */
import { createHash, randomUUID } from "node:crypto";
import {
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
  type ClassSlot,
  type TimetableSource,
  ConflictError,
  type ConflictPlan,
  type CourseCreate,
  type CourseUpdate,
  type ExternalSourceKind,
  type ExamSetRecord,
  type LockedRepository,
  type ManualUnavailable,
  NotFoundError,
  type ProgressRecord,
  type ProgressSubmission,
  type ReplanTrigger,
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
import type { GuardedAgent } from "./agent-guard";
import { recentStudyHistory, STALE_SESSION_MINUTES } from "./study-history";
import { completedTaskEnds, completedUnitIds, studySpeedFactors, taskRemainingEstimate } from "@/lib/shared/plan-math";
import { fromStoredSlot, toSchedulerWeekly, toStoredSlot, type WeeklySlot } from "@/lib/shared/weekly-availability";
import { addDays, classBusyForPlanning, classEndsChanged, expandClasses, kstDate, kstMinuteToIso } from "@/lib/shared/class-schedule";
import { calendarExclusionKey, parseFixedEventId } from "@/lib/shared/fixed-schedule";
import { assertExamDateInRange } from "@/lib/shared/exam-range";
import { EverytimeError, type EverytimeTimetable, fetchEverytimeTimetable, parseEverytimeUrl } from "./everytime";
import {
  eventsToBusy,
  exchangeCode,
  type GoogleCalendarStatus,
  GoogleCalendarError,
  type GoogleConfig,
  googleConfig,
  listPrimaryEvents,
  refreshAccessToken,
  revokeToken,
  requireConfig,
} from "./google-calendar";
import { decryptToken, encryptToken } from "./token-crypto";
import {
  buildOverview,
  buildScheduleView,
  reviewStatusOf,
  type ScheduleView,
  scopeLabels,
  type TimeRange,
} from "./views";

const contextOf = (plan: PlanData): PlanContext => ({
  courses: plan.courses,
  chapters: plan.chapters,
  units: plan.units,
  problemSets: plan.problemSets,
  questions: plan.questions,
});

/** 지정한 과목의 3·4번 데이터만 남긴 에이전트 맥락 (최초 계획용) */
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
 *   실행 중 세션이 있는 Task는 배정과 무관하게 이번 배치에서 제외 (§11 "실행 중 과업 보호", #70 — 배정 시간을 넘겨 계속하거나
 *   지난 배정·배정 없이 시작한 세션도). 단 마지막 타이머 이벤트가 STALE_SESSION_MINUTES보다 오래된 세션은 방치로 보고
 *   보호하지 않음 — 그 Task는 다시 배치되거나 보류 후보가 됨. 앞으로의 배정 없이 RUNNING인 세션은 지금부터
 *   RUNNING_SESSION_BUSY_MINUTES를 공부 중인 시간으로 봄 (activeSessionProtection)
 *
 * - 같은 사용자의 재계획·쓰기는 소유자 잠금으로 직렬화 (#84): 읽기~계산~저장이 한 트랜잭션이라
 *   동시에 와도 배정은 한 벌만 남음
 *
 * - 재계획 이력(#238): trigger(재계획을 부른 경로)는 필수 인자 — 호출부를 빠뜨리면 타입 오류. replanLocked가 같은 트랜잭션에 기록
 *
 * TODO(스케줄러 파트): 실행 중인 LEARN의 단원은 선행학습으로 인정하지 않아, 그에 걸린 인출이 잠시
 *   PREREQUISITE 보류 후보가 될 수 있음 (세션 종료 후 재계획에서 풀림)
 */
export async function replan(repo: Repository, ownerId: string, trigger: ReplanTrigger, now: Date = new Date()): Promise<ScheduleView> {
  return repo.runExclusive(ownerId, (r) => replanLocked(r, ownerId, trigger, now));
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
 * - completedUnitIds: 첫 학습이 여러 블록(A1·A2)이면 모두 끝나야 완료
 * - estimatedMinutes: 처음 예상시간 × 잔여율 × 과목·활동별 실측 속도(F08 #185, studySpeedFactors — 기록이 없으면 1)
 * - 실행 중 배정과 캘린더 바쁜 시간(#93, listCalendarBusy)은 busy로, 날짜별 수동 불가 구간(#145)은 manualUnavailable로
 *   넘겨 가용시간에서 뺌(스케줄러, 설계 정리 D1). 에브리타임 수업(#209)도 날짜로 펼쳐 busy로 넘김.
 *   실행 중 Task는 inProgressTasks로 선행조건에 남김
 * - examEndByCourseId(#146): 학생이 입력한 과목별 시험 종료 시각을 매번 DB에서 새로 읽어 넘김(최초 계획도 replanLocked를
 *   거치므로 같은 값). 스케줄러가 시험일 한국 시각 0시부터 그날 가장 늦은 종료 시각까지 공용 가용시간에서 뺌(#143).
 *   구현 가정(누락값 정책): 종료 시각이 없는 과목은 맵에서 빠짐 — 그 과목 때문에 시험일 시간을 비우지 않고(기존 동작),
 *   예시·기본 시각을 넣지 않음. 그 과목의 학습 기한은 원래대로 시험일 0시 전. 같은 날 종료 시각이 있는 과목이 있으면
 *   그 과목 몫의 차단은 그대로 적용됨.
 */
export async function loadReplanInput(r: Repository | LockedRepository, ownerId: string, now: Date = new Date()): Promise<ReplanInput> {
  const nowIso = now.toISOString();
  const [plan, meta, savedWindows, weekly, locked, activeSessions, completions, calendarBusy, manualUnavailable, history, speedSamples, classSlots, exclusions, examEnds] = await Promise.all([
    r.loadPlanData(ownerId),
    r.listTaskMeta(ownerId),
    r.listAvailability(ownerId),
    r.listWeeklyAvailability(ownerId),
    r.listLockedBlocks(ownerId, nowIso),
    r.listActiveSessions(ownerId),
    r.listTaskCompletions(ownerId),
    r.listCalendarBusy(ownerId),
    r.listManualUnavailable(ownerId),
    recentStudyHistory(r, ownerId, now),
    r.listStudySpeedSamples(ownerId),
    r.listClassSlots(ownerId),
    r.listFixedExclusions(ownerId),
    r.listExamEnds(ownerId),
  ]);
  // 에브리타임 수업(#209)은 매주 반복되는 고정 일정 — 어제 ~ 마지막 시험일로 펼쳐 busy로 넘김. 날짜별로 지운 수업(#212)과
  // 시험이 끝난 과목의 수업(시험일 당일 포함, #231)은 뺌
  const excludedClasses = new Set(exclusions.filter((x) => x.kind === "CLASS").map((x) => x.ref_key));
  const classBusy = classBusyForPlanning(classSlots, nowIso, plan.courses, excludedClasses).map(({ start, end }) => ({ start, end }));
  // 구현 가정(#212): 학생이 지운 고정 일정 구간은 "빈 공간" — 칠한 공부 시간 밖이어도 그 날짜의 가용시간으로 더함
  //   (수업·약속 시간은 깨어 있는 시간이므로). 지난 구간은 스케줄러가 now로 자름
  const windows = [...savedWindows, ...exclusions.map(({ start, end }) => ({ start, end }))];
  const weeklyWindows = weekly.map(toSchedulerWeekly);

  // 배정이 이미 끝났어도(추가시간) 세션이 실행 중이면 보호 (#70). 오래 방치된 세션은 보호하지 않음
  const running = activeSessionProtection(activeSessions, locked, now);
  const lockedTaskIds = new Set([...running.protectedTaskIds, ...locked.map((b) => b.task_id)]);
  const tasks = plan.tasks.filter((t) => !lockedTaskIds.has(t.task_id));
  const courseByTask = new Map(plan.tasks.map((t) => [t.task_id, t.course_id]));
  const metaById = new Map(meta.map((m) => [m.task_id, m]));
  const speeds = studySpeedFactors(speedSamples);
  const estimatedMinutes: Record<string, number> = {};
  for (const t of tasks) {
    const m = metaById.get(t.task_id);
    // 보조값이 없으면(저장소가 막으므로 정상 경로에서는 없음) 스케줄러 기본값을 씀
    // 같은 과목·활동의 실측 속도로 보정(F08, #185). 처음 예상시간(task_plan_meta)은 바꾸지 않음
    if (m) estimatedMinutes[t.task_id] = taskRemainingEstimate(t, m.estimated_minutes, speeds);
  }

  const input: ScheduleInput = {
    now: nowIso,
    courses: plan.courses,
    examEndByCourseId: examEnds,
    units: plan.units,
    tasks,
    estimatedMinutes,
    completedTaskEnds: completedTaskEnds(plan.tasks, completions),
    inProgressTasks: plan.tasks.filter((t) => lockedTaskIds.has(t.task_id)),
    completedUnitIds: completedUnitIds(plan.tasks),
    windows,
    weeklyWindows,
    // 실행 중 배정·배정 밖에서 공부 중인 시간(#70)과 캘린더 일정(#93)이 겹치는 부분은 공부 가능 구간이 아님
    busy: [...locked, ...running.studying, ...calendarBusy, ...classBusy],
    // 학생이 직접 입력한 날짜별 불가 구간(#145)도 공부 가능 구간에서 뺌 — 캘린더 연동 여부와 무관
    manualUnavailable,
    preservedStudyBlocks: [
      ...history,
      // 잠긴 배정의 남은 시간은 계획값, now까지의 시간은 위 타이머 이력으로 계산한다.
      ...locked.map((b) => ({
        course_id: courseByTask.get(b.task_id)!,
        start: new Date(Math.max(now.getTime(), Date.parse(b.start))).toISOString(),
        end: b.end,
      })),
      ...running.studying.map((b) => ({ course_id: courseByTask.get(b.task_id)!, start: b.start, end: b.end })),
    ],
  };
  const availability = listAvailableWindows({ windows, weeklyWindows, courses: plan.courses }, nowIso);
  return { input, plan, meta, availability };
}

/**
 * 구현 가정: 마지막 타이머 이벤트(START·PAUSE·RESUME)로부터 이 시간이 지난 실행 중 세션은 방치된 것으로 보고 재계획에서
 * 보호하지 않음 (#70 리뷰). 명세에 기준 없음(§11 "실행 중 과업 보호"의 세부 정책). 블록은 최대 60분이고 60분에 완료 확인을
 * 띄우므로, 그 세 배 동안 아무 조작이 없으면 앱을 닫았거나 잊은 것으로 봄. 세션 자체는 끝내지 않음(실제 학습시간을
 * 추측해 기록하지 않음) — 사용자가 돌아와 종료하면 보통 재계획으로 이어짐.
 */
export { STALE_SESSION_MINUTES };
/**
 * 구현 가정: 앞으로의 배정 없이 RUNNING인 세션(배정 시간을 넘긴 추가시간·지난 배정·배정 없이 시작)은 지금부터 이 시간
 * 동안 공부 중으로 보고 가용시간에서 빼고 같은 과목 연속 학습 시간에도 넣음 (§11 "실행 중 과업 보호" — 진행 중인 시간에
 * 다른 배정이 겹치지 않음). 언제 끝낼지 모르므로 짧게 잡고, 세션을 끝내면(태스크 종료 트리거) 재계획이 다시 계산함.
 * PAUSED 세션은 지금 공부 중이 아니므로 Task만 보호하고 시간은 비워 둠.
 */
export const RUNNING_SESSION_BUSY_MINUTES = 30;

/** 실행 중 세션 중 보호할 Task와, 앞으로의 배정 밖에서 지금 공부 중인 시간 (#70) */
export function activeSessionProtection(
  sessions: { task_id: string; status: "RUNNING" | "PAUSED"; last_event_at: string }[],
  locked: { task_id: string }[],
  now: Date,
): { protectedTaskIds: string[]; studying: { task_id: string; start: string; end: string }[] } {
  const staleBefore = now.getTime() - STALE_SESSION_MINUTES * 60_000;
  const fresh = sessions.filter((s) => Date.parse(s.last_event_at) >= staleBefore);
  const lockedTaskIds = new Set(locked.map((b) => b.task_id));
  const start = now.toISOString();
  const end = new Date(now.getTime() + RUNNING_SESSION_BUSY_MINUTES * 60_000).toISOString();
  return {
    protectedTaskIds: fresh.map((s) => s.task_id),
    studying: fresh.filter((s) => s.status === "RUNNING" && !lockedTaskIds.has(s.task_id)).map((s) => ({ task_id: s.task_id, start, end })),
  };
}

/**
 * 이미 소유자 잠금을 잡은 흐름(runExclusive 안)에서 쓰는 재계획. 다른 쓰기와 같은 트랜잭션으로 묶을 때 사용.
 * 핵심 충돌(#101): 스케줄러가 두 안을 돌려주면 그 쌍에 저장된 선택대로 한 안을 저장하고(없으면 기본안 options[0]),
 * 충돌 자체도 같은 트랜잭션에서 저장해 화면이 고를 수 있게 함 (applyCoreChoice).
 * 재계획 이력(#238): 같은 잠금 트랜잭션에서 trigger와 결과 요약을 한 행 남김 — 재계획(또는 같은 트랜잭션의 앞뒤 쓰기)이
 * 실패하면 이력도 롤백. 요약 형식(스냅숏)은 @swan/db ReplanSummary의 구현 가정 참고.
 */
export async function replanLocked(r: LockedRepository, ownerId: string, trigger: ReplanTrigger, now: Date = new Date()): Promise<ScheduleView> {
  const { input, plan, meta, availability } = await loadReplanInput(r, ownerId, now);
  const { chosen, conflict } = await applyCoreChoice(r, ownerId, schedule(input), input.now);

  const saved = await r.replaceSchedule(ownerId, { now: input.now, blocks: chosen.blocks, holds: chosen.unplaced });
  const savedConflict = await r.replaceCoreConflict(ownerId, conflict);
  await r.recordReplanEvent(ownerId, {
    at: input.now,
    trigger,
    summary: {
      blocks: chosen.blocks.map(({ task_id, start, end }) => ({ task_id, start, end })),
      holds: chosen.unplaced.map(({ task_id, reason }) => ({ task_id, reason })),
      core_conflict: conflict ? { task_ids: conflict.task_ids, chosen_task_id: conflict.chosen_task_id } : null,
    },
  });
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
  const [plan, meta, savedWindows, weekly, blocks, holds, marks, conflict, exclusions] = await Promise.all([
    repo.loadPlanData(ownerId),
    repo.listTaskMeta(ownerId),
    repo.listAvailability(ownerId),
    repo.listWeeklyAvailability(ownerId),
    repo.listScheduleBlocks(ownerId),
    repo.listHoldCandidates(ownerId),
    repo.listReviewMarks(ownerId),
    repo.getCoreConflict(ownerId),
    repo.listFixedExclusions(ownerId),
  ]);
  // 재계획(loadReplanInput)과 같이 지운 고정 일정 구간(#212)도 공부 가능 구간으로 보여 줌
  const windows = [...savedWindows, ...exclusions.map(({ start, end }) => ({ start, end }))];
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
    const view = await replanLocked(r, ownerId, "CORE_CONFLICT_CHOICE", now);
    return { conflict_id: current.conflict_id, keep_task_id: input.keep_task_id, applied: view.core_conflict?.chosen_task_id === input.keep_task_id, schedule: view };
  });
}

// ───────────────────────── F01 과목 수정·삭제 ─────────────────────────

/** 과목 수정·삭제 응답: 화면이 다시 조회하지 않고 갱신하도록 일정도 함께 돌려줌 */
export interface CourseChangeResult {
  course: Course;
  /** 시험 종료 시각 (#146, DB 전용 · UTC ISO 또는 null). 삭제 응답에는 없음 */
  exam_end_at?: string | null;
  /** 시험 시작 시각 (#146, 표시용). 삭제 응답에는 없음 */
  exam_start_at?: string | null;
  replanned: boolean;
  schedule: ScheduleView;
}

/**
 * 과목을 바꾸고(등록·수정·삭제) 그 때문에 에브리타임 수업이 바쁜 시간인 기간이 달라졌는지 함께 알려 줌 (#264).
 * 수업↔과목은 이름과 시험일로 이어지므로(#231 classEndDates) 과목 이름·시험일·존재 여부가 모든 과목의 공용 가용시간을 바꿈.
 */
async function changeCourse<T>(r: LockedRepository, ownerId: string, change: () => Promise<T>): Promise<{ result: T; classesChanged: boolean }> {
  const slots = await r.listClassSlots(ownerId);
  if (slots.length === 0) return { result: await change(), classesChanged: false };
  const before = await r.listCourses(ownerId);
  const result = await change();
  return { result, classesChanged: classEndsChanged(slots, before, await r.listCourses(ownerId)) };
}

/**
 * 과목 수정 → 필요하면 재계획 (§4.5 재계획 트리거).
 * 구현 가정(§11 재계획 트리거 세부): 시험일·중요도·시험 종료 시각(#146) 값이 실제로 바뀌었고 그 과목에 블록이 있을 때만 재계획.
 *  - 단 시험 종료 시각은 시험일의 공용 가용시간(#143)이라 다른 과목 배정이 바뀜 → 그 과목이 아니라 사용자의 어느 과목에든
 *    블록이 있으면 재계획 (구현 가정)
 *  - 시험일은 배정 기한(§8.3.2, 스케줄러는 시험일 0시 UTC 전까지만 배치), 중요도는 배치 순서라 바뀌면 남은 계획을 다시 계산
 *  - 이름·시험일이 바뀌어 에브리타임 수업이 바쁜 시간인 기간이 달라지면(#264) 이것도 공용 가용시간이라 어느 과목에든 블록이 있으면 재계획
 *  - 그 밖의 이름 변경은 스케줄러 입력이 아니어서 재계획하지 않음 → 배정 ID 그대로 (§4.5 "메모만 수정"과 같은 원칙)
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
  assertExamDateInRange(patch.exam_date, now);
  return repo.runExclusive(ownerId, async (r) => {
    const { result, classesChanged } = await changeCourse(r, ownerId, () => r.updateCourse(ownerId, courseId, patch));
    const { before, course, before_exam_end_at, exam_end_at, exam_start_at } = result;
    const affectsCourse = before.exam_date !== course.exam_date || before.priority_level !== course.priority_level;
    const affectsEveryCourse = before_exam_end_at !== exam_end_at || classesChanged;
    const replanned =
      (affectsEveryCourse && (await r.hasAnyTasks(ownerId))) || (affectsCourse && (await r.courseHasTasks(ownerId, courseId)));
    const schedule = replanned ? await replanLocked(r, ownerId, "COURSE_UPDATE", now) : await getScheduleView(r, ownerId, now);
    return { course, exam_end_at, exam_start_at, replanned, schedule };
  });
}

/** 과목 등록 응답 (POST /api/courses). schedule은 재계획했을 때만 새 일정, 아니면 null(일정이 그대로라 다시 만들지 않음) */
export interface CourseCreateResult {
  course: Course;
  /** 시험 종료 시각 (#146, DB 전용 · 저장된 값의 UTC ISO 또는 null) */
  exam_end_at: string | null;
  exam_start_at: string | null;
  replanned: boolean;
  schedule: ScheduleView | null;
}

/**
 * 과목 등록 → 필요하면 재계획 (#146, PR #224 리뷰).
 * 구현 가정: 새 과목에는 블록이 없지만 시험 종료 시각은 시험일의 공용 가용시간(#143)이라, 종료 시각을 넣어 등록하면
 *   다른 과목의 기존 배정이 그 시험 시간과 겹칠 수 있음 → 수정(updateCourseAndReplan)과 같은 조건으로,
 *   종료 시각이 있고 사용자의 어느 과목에든 블록이 있으면 같은 잠금 트랜잭션(#84)에서 재계획(실패 시 등록도 롤백).
 *  - 새 과목 때문에 에브리타임 수업이 바쁜 시간인 기간이 달라져도(#264) 같은 조건으로 재계획. 빈 시간이 늘 때뿐 아니라,
 *    같은 이름·다른 시험일의 과목이 생겨 이어지던 수업이 끊기면 그 수업이 다시 바쁜 시간이 됨
 *  - 둘 다 아니면 스케줄러 입력이 바뀌지 않으므로 저장만 함
 *  - 블록이 하나도 없으면(최초 계획 전) 재계획하지 않음 — 최초 계획이 종료 시각을 읽음
 */
export async function createCourseAndReplan(repo: Repository, ownerId: string, input: CourseCreate, now: Date = new Date()): Promise<CourseCreateResult> {
  assertExamDateInRange(input.exam_date, now);
  // 저장된 값(같은 순간의 UTC ISO)으로 응답 — 입력 문자열을 그대로 돌려주지 않음
  const exam_end_at = input.exam_end_at ? new Date(input.exam_end_at).toISOString() : null;
  const exam_start_at = input.exam_start_at ? new Date(input.exam_start_at).toISOString() : null;
  return repo.runExclusive(ownerId, async (r) => {
    const { result: course, classesChanged } = await changeCourse(r, ownerId, () => r.createCourse(ownerId, input));
    const replanned = (exam_end_at !== null || classesChanged) && (await r.hasAnyTasks(ownerId));
    return { course, exam_end_at, exam_start_at, replanned, schedule: replanned ? await replanLocked(r, ownerId, "COURSE_CREATE", now) : null };
  });
}

/**
 * 과목 삭제. 구현 가정(이슈 #80 제안): 블록·실행 기록이 없는 과목만 지움 (repo.deleteCourse, 아니면 409).
 * 지울 수 있는 과목에는 블록이 없어 배정·보류 후보도 없으므로 보통은 재계획하지 않음 — 재계획하면 다른 과목의
 * 앞으로의 배정 ID만 바뀜. 응답 형식은 수정과 맞춤.
 * 구현 가정(#146, PR #224 리뷰): 지운 과목에 시험 종료 시각이 있었고 사용자의 다른 과목에 블록이 있으면 같은 잠금
 *   트랜잭션에서 재계획 — 그 시험 때문에 비워 둔 시험일 시간(#143)을 다른 과목이 다시 쓸 수 있게 함.
 *   지운 과목과 이어져 있던 에브리타임 수업이 다시 바쁜 시간이 될 때도 재계획(#264). 그 밖에는 replanned false.
 * 학습범위가 없는 과목을 지우면 최초 계획(POST /api/plan)의 "학습범위가 없는 과목" 409가 풀림 (#77 보류 항목).
 */
export async function deleteCourse(repo: Repository, ownerId: string, courseId: string, now: Date = new Date()): Promise<CourseChangeResult> {
  return repo.runExclusive(ownerId, async (r) => {
    const hadExamEnd = Object.hasOwn(await r.listExamEnds(ownerId), courseId);
    const { result: course, classesChanged } = await changeCourse(r, ownerId, () => r.deleteCourse(ownerId, courseId));
    // 지운 과목에는 블록이 없었으므로 남은 블록은 모두 다른 과목 것
    const replanned = (hadExamEnd || classesChanged) && (await r.hasAnyTasks(ownerId));
    const schedule = replanned ? await replanLocked(r, ownerId, "COURSE_DELETE", now) : await getScheduleView(r, ownerId, now);
    return { course, replanned, schedule };
  });
}

// ───────────────────────── F02 학습범위 직접 고치기 (#229) ─────────────────────────

export interface CourseScope {
  chapters: Chapter[];
  units: StudyUnit[];
  problemSets: ProblemSet[];
  questions: QuestionItem[];
}

/** 한 과목의 학습범위(대단원·중단원)와 문제 자료만 골라냄 */
export function courseScopeOf(plan: PlanData, courseId: string): CourseScope {
  const chapters = plan.chapters.filter((ch) => ch.course_id === courseId);
  const ids = new Set(chapters.map((ch) => ch.chapter_id));
  const problemSets = plan.problemSets.filter((p) => p.course_id === courseId);
  const setIds = new Set(problemSets.map((p) => p.problem_set_id));
  return { chapters, units: plan.units.filter((u) => ids.has(u.chapter_id)), problemSets, questions: plan.questions.filter((q) => setIds.has(q.problem_set_id)) };
}

/** 저장된 학습범위 조회 — 계획 만들기 2단계를 다시 열어도 해석 결과를 보고 고칠 수 있게. 다른 사용자의 과목이면 404 */
export async function getCourseScope(repo: Repository, ownerId: string, courseId: string): Promise<CourseScope> {
  await repo.getCourse(ownerId, courseId);
  return courseScopeOf(await repo.loadPlanData(ownerId), courseId);
}

/** 대단원·중단원 이름 바꾸기. ID는 그대로라 계획이 있어도 재계획하지 않음(과업 이름은 단원 이름에서 다시 만들어짐) */
export async function renameCourseScope(repo: Repository, ownerId: string, courseId: string, input: { kind: "CHAPTER" | "UNIT"; id: string; name: string }): Promise<CourseScope> {
  return courseScopeOf(await repo.renameScope(ownerId, courseId, input), courseId);
}

/** 대단원·중단원 지우기. 계획(블록)·실행 기록이 있는 과목이면 409 (구현 가정 — 이슈 #229) */
export async function deleteCourseScope(repo: Repository, ownerId: string, courseId: string, input: { kind: "CHAPTER" | "UNIT"; id: string }): Promise<CourseScope & { removed: { chapters: number; units: number; questions: number; problemSets: number } }> {
  const r = await repo.deleteScope(ownerId, courseId, input);
  return { ...courseScopeOf(r.plan, courseId), removed: r.removed };
}

// ───────────────────────── F03 기출 이름 직접 입력 (#228) ─────────────────────────

/** 구현 가정(#228): 예상 시간을 적지 않으면 기출 한 회분 60분, 적을 수 있는 범위 10~180분(10분 단위) */
export const EXAM_DEFAULT_MINUTES = 60;
export const EXAM_MAX_MINUTES = 180;
const EXAM_PART_MAX = 60;

/** 60분 넘는 기출은 10분 단위로 고르게 나눔 (최초 과업 정책의 학습 분할과 같은 방식 — 예: 90분 → 50+40) */
export function splitExamMinutes(total: number): number[] {
  const n = Math.ceil(total / EXAM_PART_MAX);
  const slots = total / 10;
  return Array.from({ length: n }, (_, i) => (Math.floor(slots / n) + (i < slots % n ? 1 : 0)) * 10);
}

/**
 * 기출 이름 → 공통 계약 형식(ProblemSet + QuestionItem). 계약을 바꾸지 않으려고 기출 한 회분을
 * "과목 전체 중단원에 연결된 문항"으로 표현한다(이슈 #228 고려할 점). 60분 넘으면 문항 조각 "1/2"·"2/2"로 나눔.
 */
export function examAsProblemSet(courseId: string, name: string, minutes: number, unitIds: string[], newId: (prefix: string) => string = (p) => `${p}_${randomUUID()}`) {
  const parts = splitExamMinutes(minutes);
  const problemSet: ProblemSet = { problem_set_id: newId("ps"), course_id: courseId, label: name, question_range_raw: `전체 · ${minutes}분` };
  const questions: QuestionItem[] = parts.map((_, i) => ({
    question_id: newId("q"),
    problem_set_id: problemSet.problem_set_id,
    label: parts.length > 1 ? `${i + 1}/${parts.length}` : "전체",
    unit_ids: unitIds,
  }));
  return { problemSet, questions, parts };
}

/** 최초 계획에 넘길 기출 지정·문항 시간: 대상 과목의 기출만, 문항은 조각 순서대로 저장한 시간을 나눠 붙임 */
export function examOptions(ctx: { problemSets: ProblemSet[]; questions: QuestionItem[] }, exams: ExamSetRecord[]): { exam_set_ids?: string[]; question_minutes?: { question_id: string; estimated_minutes: number }[] } {
  const inCtx = exams.filter((e) => ctx.problemSets.some((p) => p.problem_set_id === e.problem_set_id));
  if (!inCtx.length) return {};
  const question_minutes = inCtx.flatMap((e) => {
    const qs = ctx.questions.filter((q) => q.problem_set_id === e.problem_set_id);
    const parts = splitExamMinutes(e.estimated_minutes);
    // 조각 수가 맞지 않으면(직접 만든 형식이 아님) 정책 기본 문항 시간을 씀
    if (qs.length !== parts.length) return [];
    const order = (label: string) => (label === "전체" ? 1 : Number(label.split("/")[0]));
    return [...qs].sort((a, b) => order(a.label) - order(b.label)).map((q, i) => ({ question_id: q.question_id, estimated_minutes: parts[i]! }));
  });
  return { exam_set_ids: inCtx.map((e) => e.problem_set_id), ...(question_minutes.length ? { question_minutes } : {}) };
}

/** 과목의 직접 입력한 기출 목록. 남의 과목이면 404 */
export async function listCourseExams(repo: Repository, ownerId: string, courseId: string): Promise<ExamSetRecord[]> {
  await repo.getCourse(ownerId, courseId);
  return (await repo.listExamSets(ownerId)).filter((e) => e.course_id === courseId);
}

/**
 * 기출 이름(+예상 시간)만 적어 저장 (#228). LLM을 쓰지 않음. 학습범위(중단원)가 먼저 있어야 함(409).
 * 계획이 이미 있는 과목이면 409 (최초 계획에서만 기출 과업이 생김 — 구현 가정).
 */
export async function addCourseExam(repo: Repository, ownerId: string, courseId: string, input: { name: string; minutes?: number }): Promise<ExamSetRecord> {
  await repo.getCourse(ownerId, courseId);
  const plan = await repo.loadPlanData(ownerId);
  const chapterIds = new Set(plan.chapters.filter((ch) => ch.course_id === courseId).map((ch) => ch.chapter_id));
  const unitIds = plan.units.filter((u) => chapterIds.has(u.chapter_id)).sort((a, b) => a.display_order - b.display_order).map((u) => u.unit_id);
  if (!unitIds.length) throw new ConflictError("학습범위가 없습니다. 실라버스(또는 짭라버스)를 먼저 올려 주세요");
  const minutes = input.minutes ?? EXAM_DEFAULT_MINUTES;
  const { problemSet, questions } = examAsProblemSet(courseId, input.name.trim(), minutes, unitIds);
  return repo.addExamSet(ownerId, courseId, { problemSet, questions, estimated_minutes: minutes });
}

export async function removeCourseExam(repo: Repository, ownerId: string, courseId: string, problemSetId: string): Promise<ExamSetRecord> {
  return repo.deleteExamSet(ownerId, courseId, problemSetId);
}

// ───────────────────────── F02·F03 외부 AI 텍스트 ─────────────────────────

export const PROBLEM_LIST_REMOVED_WARNING = "이전 문제 목록은 옛 단원에 연결돼 있어 함께 지웠습니다. 문제 목록을 다시 제출하세요";
/** #228: 실라버스를 다시 내면 직접 넣은 기출도 옛 단원을 가리켜 함께 지워짐 — 기출 탭에서 다시 넣으라고 알림 */
export const examsRemovedWarning = (labels: string[]) =>
  `직접 넣은 기출(${labels.join(", ")})도 옛 단원에 연결돼 있어 함께 지웠습니다. '기출' 탭에서 기출 이름을 다시 넣어 주세요`;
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

/** 호출 상한(#85)이 붙은 에이전트면 원문 저장 전에 상한만 미리 확인 (상한이면 429 AgentRateLimitError) */
async function preflightAgent(agent: SwanAgent | GuardedAgent, step: Parameters<GuardedAgent["assertAvailable"]>[0]): Promise<void> {
  if ("assertAvailable" in agent) await agent.assertAvailable(step);
}

/**
 * 원문을 보관하고, 에이전트(검증 래퍼)로 3·4번 스키마로 해석해 저장합니다 (F02·F03).
 *
 * 같은 과목+종류(실라버스·짭라버스는 한 단위 / 문제 목록)를 다시 내면 더하지 않고 교체합니다 (#83):
 *  - 실라버스 계열: 그 과목의 챕터·단원과, 옛 단원에 묶인 문제 자료·문항까지 지우고 새 결과 저장 (경고로 알림)
 *  - 문제 목록: 그 과목의 문제 자료·문항만 교체 (단원은 그대로)
 *  - 지울 것이 있는데 그 과목에 실행 기록·블록이 있으면 409(COURSE_HAS_RECORDS → COURSE_HAS_BLOCKS 순, #80과 같은 판정).
 *    지울 것이 없으면(처음 제출, 계획 후 문제 목록 첫 제출) 지금처럼 더함
 *  - 원문은 지우지 않음. 저장 시점은 지금과 같음(잠금 밖 사전 확인 뒤·LLM 전, 잠금 없음) — LLM 실패·잠금 안 409여도 남음.
 *    다만 호출 상한(#85)에 걸리면 LLM을 부르지도 않으므로 원문을 저장하기 전에 먼저 확인해 429로 끝냄(재시도마다 원문이 쌓이지 않게)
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
  await preflightAgent(agent, input.kind === "RECALL_PROBLEM_LIST" ? "parseProblemList" : "parseSyllabus");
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
  const { course, ctx, removed } = await prepareSourceReplacement(repo, ownerId, input.course_id, "SYLLABUS");
  await preflightAgent(agent, "readSyllabus");
  const files = input.files.map((f) => ({
    name: f.name,
    mime_type: f.mime_type,
    size_bytes: f.data.byteLength,
    sha256: createHash("sha256").update(f.data).digest("hex"),
  }));
  // #187 결정성: 지금 저장된 학습범위를 만든 원본과 내용(파일 SHA-256·텍스트·시험범위)이 같으면 그 대단원 묶음을 넘겨,
  // 원문에 대단원이 없어 LLM이 묶어야 할 때도 같은 파일 → 같은 대단원이 되게 함 (agent가 중단원 이름·순서가 같을 때만 씀)
  const last = await repo.latestSyllabusSource(ownerId, course.course_id);
  const norm = (v: string | null | undefined) => v?.trim() || null;
  const sameContent =
    !!last && last.kind === "SYLLABUS" && last.files.join(",") === files.map((f) => f.sha256).join(",") &&
    norm(last.text) === norm(input.text) && norm(last.exam_scope) === norm(input.exam_scope);
  const previous = sameContent && removed.units.length ? groupingOf(removed) : undefined;
  const source_id = await repo.saveSyllabusUpload(ownerId, course.course_id, { files, text: input.text, exam_scope: input.exam_scope });
  const out = await agent.readSyllabus(
    course,
    { files: input.files, text: input.text, exam_scope: input.exam_scope, ...(previous ? { previous } : {}) },
    ctx,
  );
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
  const examIds = new Set((await repo.listExamSets(ownerId)).filter((e) => e.course_id === course.course_id).map((e) => e.problem_set_id));
  const { removed, kept } = splitForReplacement(plan, course.course_id, kind, examIds);
  if (hasReplacementTargets(removed)) assertSourceReplaceable(await repo.courseActivity(ownerId, course.course_id));
  return { course, ctx: contextOf(kept), removed };
}

/** 저장된 대단원·중단원 → 이름 묶음 (중단원 표시 순서대로, 대단원은 첫 중단원 순서대로) */
function groupingOf(rows: { chapters: Chapter[]; units: StudyUnit[] }): { chapters: { name: string; units: string[] }[] } {
  const units = [...rows.units].sort((a, b) => a.display_order - b.display_order);
  const chapters = rows.chapters
    .map((c) => ({ c, us: units.filter((u) => u.chapter_id === c.chapter_id) }))
    .filter((x) => x.us.length)
    .sort((a, b) => a.us[0]!.display_order - b.us[0]!.display_order);
  return { chapters: chapters.map((x) => ({ name: x.c.name, units: x.us.map((u) => u.name) })) };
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
  // 실라버스 직접 해석(readSyllabus)의 단원별 주 수(#191)도 함께 교체 저장 — 최초 계획에서 단원별 예상시간 근거로 씀
  const examsBefore = (await repo.listExamSets(ownerId)).filter((e) => e.course_id === course.course_id);
  const res = await repo.replaceCourseSource(ownerId, course.course_id, {
    kind,
    chapters: out.chapters,
    units: out.units,
    workloads: out.workloads ?? [],
  });
  return {
    source_id,
    kind,
    chapters: out.chapters,
    units: out.units,
    warnings: [
      ...out.warnings,
      ...(res.removed.problem_sets > examsBefore.length ? [PROBLEM_LIST_REMOVED_WARNING] : []),
      ...(examsBefore.length && res.removed.problem_sets > 0 ? [examsRemovedWarning(examsBefore.map((e) => e.label))] : []),
      ...(res.kept_existing ? [EMPTY_RESULT_KEPT_WARNING] : []),
    ],
    removed: res.removed,
  };
}

// ───────────────────────── F04 최초 계획 ─────────────────────────

/**
 * 최초 블록 구성(LLM) → 저장 → 재계획(코드).
 * 구현 가정: 최초 계획은 과목당 한 번 — 이미 블록이 있는 과목은 대상이 아님 (새 과업 추가 요청은 결정 #172로 없음).
 * course_ids가 없으면 블록이 아직 없는 모든 과목이 대상.
 *
 * 동시성(#71): ① 대상 확인과 ② LLM 호출은 잠금 밖(빠른 실패, LLM이 다른 요청을 막지 않게).
 * ③ 잠금 안에서 최신 계획을 다시 읽어 대상 과목이 그사이 사라졌거나(404) 계획이 생겼으면(409) 저장하지 않고,
 * 아니면 저장과 재계획을 한 트랜잭션으로 → 동시에 두 번 와도 블록은 한 벌, 재계획이 실패하면 블록도 저장되지 않음.
 * 구현 가정: request_id가 없어 재전송을 구분할 수 없으므로 실패 후 다시 요청하면 LLM을 다시 부름.
 *
 * 학습 강도(#113): options.intensity를 대상 과목 전체의 에이전트 입력으로 그대로 넘김, 생략하면 DEFAULT_STUDY_INTENSITY.
 * 구현 가정(#109 결정 전): 요청 한 번에 하나, 저장하지 않음(재계획에는 쓰지 않음). 과목 중요도와 별개.
 * 허용하지 않은 값은 라우트의 zod 검증(400 VALIDATION)과 에이전트 래퍼(400 AGENT_INPUT)가 막음.
 *
 * 단원별 분량 근거(#191): 실라버스 해석 때 저장한 주 수 중 대상 과목 단원의 것만 unit_workloads로 넘김.
 * 주 수가 없는 단원은 빠지고, 에이전트가 기본 시간으로 잡음. 하나도 없으면 넘기지 않음(지금과 같은 결과).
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

  const unitIds = new Set(ctx.units.map((u) => u.unit_id));
  const unit_workloads = (await repo.listUnitWorkloads(ownerId)).filter((w) => unitIds.has(w.unit_id));
  // #228: 직접 입력한 기출만 기출문제풀이 과업이 됨 (문항 조각별 시간은 저장한 예상 시간을 나눈 값)
  const exams = examOptions(ctx, await repo.listExamSets(ownerId));
  const out = await agent.buildInitialTasks(ctx, {
    intensity: options.intensity ?? DEFAULT_STUDY_INTENSITY,
    ...(unit_workloads.length ? { unit_workloads } : {}),
    ...exams,
  });

  return repo.runExclusive(ownerId, async (r) => {
    // LLM을 기다리는 사이 같은 과목의 최초 계획이 먼저 저장됐을 수 있으므로 최신 상태로 다시 확인
    pickInitialTargets(await r.loadPlanData(ownerId), [...ids]);
    // 학습범위가 그사이 바뀌어 옛 단원을 가리키면 savePlanAdditions의 validatePlanData가 거부(422)
    await r.savePlanAdditions(ownerId, { tasks: out.tasks, taskMeta: out.meta });
    return replanLocked(r, ownerId, "INITIAL_PLAN", now);
  });
}

/**
 * 지금 최초 계획을 만들 수 있는 과목(ready)과, 과업이 없지만 학습범위도 없는 과목(needs_scope) (#214).
 * 다른 과목에 이미 계획이 있어도 새 과목·실라버스를 다시 올린 과목만 골라 계획을 만들 수 있게 화면이 씀.
 * 구현 가정: 시험 당일이거나 지난 과목(한국 날짜)은 배정할 자리가 없어(기한 = 시험일 0시) 제안하지 않음.
 */
export function planTargets(plan: PlanData, now: Date = new Date()): { ready: Course[]; needs_scope: Course[] } {
  const planned = new Set(plan.tasks.map((t) => t.course_id));
  const courseOfChapter = new Map(plan.chapters.map((ch) => [ch.chapter_id, ch.course_id]));
  const scoped = new Set(plan.units.map((u) => courseOfChapter.get(u.chapter_id)));
  const open = plan.courses.filter((c) => !planned.has(c.course_id) && c.exam_date > kstDate(now.getTime()));
  return { ready: open.filter((c) => scoped.has(c.course_id)), needs_scope: open.filter((c) => !scoped.has(c.course_id)) };
}

/** 최초 계획 대상 과목: 지정한 과목은 존재(404)·계획 없음(409)을 확인, 없으면 계획 없는 모든 과목 */
function pickInitialTargets(plan: PlanData, courseIds: string[] | undefined): Course[] {
  const planned = new Set(plan.tasks.map((t) => t.course_id));
  let targets: Course[];
  if (courseIds && courseIds.length > 0) {
    targets = [...new Set(courseIds)].map((id) => {
      const c = plan.courses.find((x) => x.course_id === id);
      if (!c) throw new NotFoundError(`과목(${id})을 찾을 수 없습니다`);
      if (planned.has(id)) throw new ConflictError(`과목(${c.name})에는 이미 계획이 있습니다`);
      return c;
    });
  } else {
    targets = plan.courses.filter((c) => !planned.has(c.course_id));
  }
  if (targets.length === 0) throw new ConflictError("계획을 새로 만들 과목이 없습니다 (과목을 먼저 등록하거나, 이미 계획이 있습니다)");
  return targets;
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
  const scheduleView = await replan(repo, ownerId, "PROGRESS", now);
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
    const schedule = res.duplicate ? await getScheduleView(r, ownerId, now) : await replanLocked(r, ownerId, "DAILY_REVIEW", now);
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
    return { windows: saved, schedule: await replanLocked(r, ownerId, "AVAILABILITY", now) };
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
    const schedule = await replanLocked(r, ownerId, "WEEKLY_AVAILABILITY", now);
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
    const busy = await r.replaceCalendarBusy(ownerId, intervals, { now: now.toISOString() });
    return { busy, schedule: await replanLocked(r, ownerId, "CALENDAR_BUSY", now) };
  });
}

// ───────────────────────── 에브리타임 수업 시간표 (#209) ─────────────────────────

export interface TimetableResult {
  source: TimetableSource | null;
  slots: ClassSlot[];
  schedule: ScheduleView;
}

/**
 * 에브리타임 공개 시간표 URL → 수업 시간 교체 저장 → 재계획 (§4.5 트리거 "캘린더 일정 변경").
 * 에브리타임 요청은 잠금 밖(느린 외부 호출이 다른 쓰기를 막지 않게), 저장과 재계획은 한 잠금 트랜잭션(#84).
 * 학생이 칠한 공부 가능 시간은 그대로 — 수업은 재계획 때 busy로 빠짐(loadReplanInput).
 * 구현 가정: 시간이 있는 수업이 하나도 없으면 지금 저장된 수업을 지우지 않고 400(NOT_FOUND)으로 알림.
 */
export async function importEverytimeAndReplan(
  repo: Repository,
  ownerId: string,
  url: string,
  now: Date = new Date(),
  fetchTimetable: (identifier: string) => Promise<EverytimeTimetable> = fetchEverytimeTimetable,
): Promise<TimetableResult> {
  const identifier = parseEverytimeUrl(url);
  const table = await fetchTimetable(identifier);
  if (table.slots.length === 0) {
    throw new EverytimeError("NOT_FOUND", "시간표에 요일·시간이 있는 수업이 없어요. 에브리타임에서 시간표를 확인해 주세요");
  }
  return repo.runExclusive(ownerId, async (r) => {
    const saved = await r.replaceClassSlots(ownerId, table.slots, {
      provider: "EVERYTIME",
      url: `https://everytime.kr/@${identifier}`,
      label: table.label,
      imported_at: now.toISOString(),
    });
    return { ...saved, schedule: await replanLocked(r, ownerId, "TIMETABLE_IMPORT", now) };
  });
}

/** 시간표 연결 해제: 수업을 모두 지우고 재계획 (한 잠금 트랜잭션) */
export async function clearTimetableAndReplan(repo: Repository, ownerId: string, now: Date = new Date()): Promise<TimetableResult> {
  return repo.runExclusive(ownerId, async (r) => {
    const saved = await r.replaceClassSlots(ownerId, [], null);
    return { ...saved, schedule: await replanLocked(r, ownerId, "TIMETABLE_CLEAR", now) };
  });
}

// ───────────────────────── Google 캘린더 연동 (#210) ─────────────────────────

export interface GoogleDeps {
  config?: GoogleConfig | null;
  fetchImpl?: typeof fetch;
}

/** 연결 상태 (토큰 없이). configured: 서버에 OAuth 클라이언트가 설정됐는가 */
export async function getGoogleCalendarStatus(repo: Repository | LockedRepository, ownerId: string, deps: GoogleDeps = {}): Promise<GoogleCalendarStatus> {
  const config = deps.config === undefined ? googleConfig() : deps.config;
  const [conn, busy] = await Promise.all([repo.getGoogleCalendarConnection(ownerId), repo.listCalendarBusy(ownerId)]);
  return {
    configured: config !== null,
    connected: conn !== null,
    email: conn?.email ?? null,
    connected_at: conn?.connected_at ?? null,
    last_synced_at: conn?.last_synced_at ?? null,
    event_count: busy.filter((b) => b.event_key?.startsWith("google:")).length,
  };
}

/**
 * 동기화 범위: 어제(한국 날짜) 0시 ~ 마지막 시험일과 오늘+4주 중 늦은 날의 다음 날 0시.
 * 구현 가정: 나중에 더 늦은 시험이 추가돼도 다시 동기화 전까지 4주 안의 일정은 막도록 최소 4주를 읽음
 */
export function calendarSyncRange(examDates: string[], now: Date): { timeMin: string; timeMax: string } {
  const today = kstDate(now.toISOString());
  const minEnd = addDays(today, 28);
  const lastExam = examDates.length ? [...examDates].sort().at(-1)! : minEnd;
  const last = lastExam > minEnd ? lastExam : minEnd;
  return { timeMin: kstMinuteToIso(addDays(today, -1), 0), timeMax: kstMinuteToIso(addDays(last, 1), 0) };
}

export interface CalendarSyncResult {
  status: GoogleCalendarStatus;
  busy: CalendarBusyInterval[];
  schedule: ScheduleView;
}

/**
 * 캘린더 다시 동기화 → 재계획 (#210, §4.5 "캘린더 일정 변경"). 홈의 '캘린더 다시 동기화' 버튼과 연결 직후에 부름.
 * 토큰 갱신·일정 읽기는 잠금 밖(느린 외부 호출), 바쁜 시간 교체 + 재계획은 한 잠금 트랜잭션(#84, saveCalendarBusyAndReplan과 같음).
 * 연결이 없으면 409 NOT_CONNECTED, 권한이 취소·만료됐으면 401 AUTH_FAILED(저장된 일정은 그대로).
 */
export async function syncGoogleCalendarAndReplan(repo: Repository, ownerId: string, now: Date = new Date(), deps: GoogleDeps = {}): Promise<CalendarSyncResult> {
  const config = deps.config ?? requireConfig();
  const fetchImpl = deps.fetchImpl ?? fetch;
  const conn = await repo.getGoogleCalendarConnection(ownerId);
  if (!conn) throw new GoogleCalendarError("NOT_CONNECTED", "Google 캘린더가 연결되어 있지 않아요. 먼저 연결해 주세요");

  // 토큰은 암호화해 저장(token-crypto.ts). 풀 수 없으면(키가 바뀜) 다시 연결하도록 안내
  const refreshToken = decryptToken(conn.refresh_token, config.tokenKey);
  if (!refreshToken) throw new GoogleCalendarError("AUTH_FAILED", "저장된 Google 연결 정보를 읽지 못했어요. 다시 연결해 주세요");
  let accessToken = conn.access_token ? decryptToken(conn.access_token, config.tokenKey) : null;
  if (!accessToken || !conn.access_expires_at || Date.parse(conn.access_expires_at) <= now.getTime()) {
    const t = await refreshAccessToken(config, refreshToken, now, fetchImpl);
    accessToken = t.access_token;
    await repo.updateGoogleCalendarConnection(ownerId, {
      access_token: encryptToken(t.access_token, config.tokenKey),
      access_expires_at: t.access_expires_at,
      // Google이 새 refresh_token을 주면(rotation) 바꿔 저장
      ...(t.refresh_token ? { refresh_token: encryptToken(t.refresh_token, config.tokenKey) } : {}),
    }, conn.connected_at);
  }
  const courses = (await repo.loadPlanData(ownerId)).courses;
  const { timeMin, timeMax } = calendarSyncRange(courses.map((c) => c.exam_date), now);
  const events = eventsToBusy(await listPrimaryEvents(accessToken, timeMin, timeMax, fetchImpl));

  return repo.runExclusive(ownerId, async (r) => {
    // Google을 읽는 동안(잠금 밖) 연결을 해제했거나 다른 계정으로 다시 연결했으면 옛 일정을 저장하지 않음 (#241)
    const current = await r.getGoogleCalendarConnection(ownerId);
    if (!current || current.connected_at !== conn.connected_at) {
      throw new GoogleCalendarError("NOT_CONNECTED", "동기화하는 동안 Google 캘린더 연결이 바뀌었어요. 연결 상태를 확인한 뒤 다시 동기화해 주세요");
    }
    // 주차 상세에서 지운 캘린더 일정(#212)은 다시 동기화해도 넣지 않음. 잠금 안에서 읽어, 동기화 중에 확정한 지우기도 반영.
    // 키는 이벤트 키 + 시작 시각 — Google에서 시간을 옮긴 일정은 새 일정으로 보고 다시 막음
    const dismissed = new Set((await r.listFixedExclusions(ownerId)).filter((x) => x.kind === "CALENDAR").map((x) => x.ref_key));
    const intervals = events.filter((b) => !b.event_key || !dismissed.has(calendarExclusionKey(b.event_key, b.start)));
    const busy = await r.replaceCalendarBusy(ownerId, intervals, { now: now.toISOString() });
    await r.updateGoogleCalendarConnection(ownerId, { last_synced_at: now.toISOString() });
    const schedule = await replanLocked(r, ownerId, "CALENDAR_SYNC", now);
    return { status: await getGoogleCalendarStatus(r, ownerId, { config }), busy, schedule };
  });
}

/** 연결 결과: 연결(토큰 저장)은 됐는데 첫 동기화만 실패할 수 있음 — 그때 synced=false와 오류 코드 */
export type GoogleConnectResult = (CalendarSyncResult & { synced: true }) | { synced: false; syncError: GoogleCalendarError; status: GoogleCalendarStatus };

/**
 * OAuth 콜백: code → 토큰 저장(암호화) → 바로 동기화·재계획.
 * 토큰 교환이 실패하면 던짐(연결 안 됨). 저장 뒤 첫 동기화가 실패하면 연결은 남기고 synced=false로 알림
 * (콜백이 "연결하지 못했어요" 대신 "연결됐지만 일정을 못 읽었어요"로 안내 — 다시 동기화로 회복).
 */
export async function connectGoogleCalendar(
  repo: Repository,
  ownerId: string,
  code: string,
  redirectUri: string,
  now: Date = new Date(),
  deps: GoogleDeps = {},
): Promise<GoogleConnectResult> {
  const config = deps.config ?? requireConfig();
  const t = await exchangeCode(config, code, redirectUri, now, deps.fetchImpl ?? fetch);
  await repo.saveGoogleCalendarConnection(ownerId, {
    email: t.email,
    access_token: encryptToken(t.access_token, config.tokenKey),
    access_expires_at: t.access_expires_at,
    refresh_token: t.refresh_token ? encryptToken(t.refresh_token, config.tokenKey) : null,
    connected_at: now.toISOString(),
  });
  try {
    return { ...(await syncGoogleCalendarAndReplan(repo, ownerId, now, { ...deps, config })), synced: true };
  } catch (e) {
    if (!(e instanceof GoogleCalendarError)) throw e;
    return { synced: false, syncError: e, status: await getGoogleCalendarStatus(repo, ownerId, { config }) };
  }
}

/**
 * 연결 해제: 연결과 Google에서 읽은 일정을 지우고 재계획 (직접 넘긴 바쁜 시간도 함께 비움 — 캘린더 출처는 하나).
 * Google 쪽 권한도 취소(revoke)함 — 잠금 밖, 실패해도 해제는 계속
 */
export async function disconnectGoogleCalendarAndReplan(repo: Repository, ownerId: string, now: Date = new Date(), deps: GoogleDeps = {}): Promise<{ schedule: ScheduleView; revoked: boolean }> {
  const config = deps.config === undefined ? googleConfig() : deps.config;
  const conn = await repo.getGoogleCalendarConnection(ownerId);
  const token = conn && config ? decryptToken(conn.refresh_token, config.tokenKey) : null;
  const revoked = token ? await revokeToken(token, deps.fetchImpl ?? fetch) : false;
  return repo.runExclusive(ownerId, async (r) => {
    await r.deleteGoogleCalendarConnection(ownerId);
    await r.replaceCalendarBusy(ownerId, []);
    return { schedule: await replanLocked(r, ownerId, "CALENDAR_DISCONNECT", now), revoked };
  });
}

// ───────────────────────── 고정 일정 지우기 (#212) ─────────────────────────

/**
 * 주차 상세의 '지우기 → 선택 → 확정': 고른 고정 일정(수업은 그날 한 번, 캘린더 일정은 그 일정)을 지움.
 * ids는 GET /api/fixed-schedule의 FixedEvent.id (class:<slot_id>:<날짜> · cal:<busy_id>). 형식이 틀리면 400, 없는 일정은 404.
 * 지운 구간은 다음 재계획에서 빈 시간(가용시간)이 됨 — 재계획은 학생이 '리플래닝' 버튼으로 실행(#213), 여기서는 저장만.
 */
export async function removeFixedEvents(repo: Repository, ownerId: string, ids: string[], now: Date = new Date()): Promise<{ removed: number }> {
  const classes: { slot_id: string; date: string; start: string; end: string }[] = [];
  const calendarKeys: string[] = [];
  const slots = new Map((await repo.listClassSlots(ownerId)).map((s) => [s.slot_id, s]));
  for (const id of new Set(ids)) {
    const p = parseFixedEventId(id);
    if (!p) throw new BadFixedEventIdError(id);
    if (p.kind === "CALENDAR") {
      calendarKeys.push(p.key);
      continue;
    }
    const slot = slots.get(p.slot_id);
    if (!slot) throw new NotFoundError(`수업(${p.slot_id})을 찾을 수 없습니다`);
    const [occ] = expandClasses([slot], p.date, p.date);
    if (!occ) throw new NotFoundError(`${p.date}에는 ${slot.name} 수업이 없습니다`);
    classes.push({ slot_id: slot.slot_id, date: p.date, start: occ.start, end: occ.end });
  }
  return repo.removeFixedEvents(ownerId, { classes, calendarKeys }, { now: now.toISOString() });
}

/** 고정 일정 키 형식이 틀림 → 400 */
export class BadFixedEventIdError extends Error {
  readonly code = "BAD_FIXED_EVENT_ID";
  constructor(id: string) {
    super(`고정 일정 키(${id})의 형식이 올바르지 않습니다`);
  }
}

// ───────────────────────── 날짜별 수동 불가 구간 (#145) ─────────────────────────

/**
 * 날짜별 수동 불가 구간 추가·수정·삭제 → 재계획 (§4.5 트리거 "캘린더 일정 변경", F01·F09).
 * 주간 패턴·날짜 구간 가용시간·캘린더 일정과 따로 저장되어 서로 덮어쓰지 않고, 재계획 때만 스케줄러가 합쳐 뺌
 * (매주 수 19~22시 가능 + 이번 수요일만 19~20시 불가 → 그 주는 20시부터, 다음 주는 19시부터).
 * Google 미연동 사용자도 이것만으로 동작. 겹치는 캘린더 일정이 있으면 둘을 합친 범위가 빠짐.
 * 구현 가정: 저장과 재계획을 한 잠금 트랜잭션(#84) — 재계획이 실패하면 변경도 롤백되어 그대로 다시 요청하면 됨.
 * 구현 가정: 지난 구간도 저장은 받음(지난 시간은 어차피 가용시간이 아님, 스케줄러가 now로 자름).
 */
export async function addManualUnavailableAndReplan(
  repo: Repository,
  ownerId: string,
  window: WindowInput,
  now: Date = new Date(),
): Promise<{ unavailable: ManualUnavailable; schedule: ScheduleView }> {
  return repo.runExclusive(ownerId, async (r) => {
    const unavailable = await r.createManualUnavailable(ownerId, window);
    return { unavailable, schedule: await replanLocked(r, ownerId, "MANUAL_UNAVAILABLE_ADD", now) };
  });
}

/** 수정 → 재계획. 다른 사용자의 구간·없는 구간은 404 (addManualUnavailableAndReplan 참고) */
export async function updateManualUnavailableAndReplan(
  repo: Repository,
  ownerId: string,
  unavailableId: string,
  window: WindowInput,
  now: Date = new Date(),
): Promise<{ unavailable: ManualUnavailable; schedule: ScheduleView }> {
  return repo.runExclusive(ownerId, async (r) => {
    const unavailable = await r.updateManualUnavailable(ownerId, unavailableId, window);
    return { unavailable, schedule: await replanLocked(r, ownerId, "MANUAL_UNAVAILABLE_UPDATE", now) };
  });
}

/** 삭제 → 재계획. 다른 사용자의 구간·없는 구간은 404 (addManualUnavailableAndReplan 참고) */
export async function deleteManualUnavailableAndReplan(
  repo: Repository,
  ownerId: string,
  unavailableId: string,
  now: Date = new Date(),
): Promise<{ unavailable: ManualUnavailable; schedule: ScheduleView }> {
  return repo.runExclusive(ownerId, async (r) => {
    const unavailable = await r.deleteManualUnavailable(ownerId, unavailableId);
    return { unavailable, schedule: await replanLocked(r, ownerId, "MANUAL_UNAVAILABLE_DELETE", now) };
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
  const [meta, session, records, totals, blocks, holds, speedSamples] = await Promise.all([
    repo.listTaskMeta(ownerId),
    repo.getActiveSession(ownerId, taskId),
    repo.listProgressRecords(ownerId, taskId),
    repo.sessionTotals(ownerId),
    repo.listScheduleBlocks(ownerId),
    repo.listHoldCandidates(ownerId),
    repo.listStudySpeedSamples(ownerId),
  ]);
  const hold = holds.find((h) => h.task_id === taskId);
  const taskMeta = meta.find((m) => m.task_id === taskId) ?? null;
  return {
    task,
    course: plan.courses.find((c) => c.course_id === task.course_id)!,
    meta: taskMeta,
    /** 남은 예상시간(분). 재계획(loadReplanInput)과 같은 함수·같은 입력 — 실측 속도 보정 포함 (F08, #279). 보조값이 없으면 null */
    remaining_estimate_minutes: taskMeta ? taskRemainingEstimate(task, taskMeta.estimated_minutes, studySpeedFactors(speedSamples)) : null,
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
