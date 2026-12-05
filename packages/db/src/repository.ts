/**
 * 저장소 계층 (백엔드)
 *
 * - API 라우트는 Prisma를 직접 다루지 않고 이 계층만 씁니다.
 * - 돌려주는 값은 전부 zod로 검증한 공통 타입(@swan/contracts) 또는 DB 전용 타입(./types)입니다.
 * - 저장 전 검증: 공통 스키마(zod) + validatePlanData(참조·소속·중복)를 모두 통과해야 저장합니다.
 * - 수행률 처리는 recordProgress / applyProgress만 사용합니다 (LLM 사용 금지).
 * - 사용자 구분은 ownerId 하나로 합니다. ownerId는 로그인 세션(accounts.ts, #87)에서만 나옴.
 * - 동시성(#84): 같은 사용자의 쓰기는 소유자 advisory 잠금(./lock)으로 직렬화합니다.
 *   · 재계획 입력을 바꾸는 쓰기 메서드는 바깥에서 단독으로 불려도 스스로 잠금을 잡습니다(exclusive).
 *   · 여러 단계를 읽고 쓰는 서비스는 repo.runExclusive(ownerId, (r) => ...) 안에서 넘겨받은 r만 씁니다.
 *     r은 같은 트랜잭션을 쓰고, 쓰기 메서드는 다시 잠그지 않습니다(재진입). 잠금 안에서 바깥 repo를 쓰면 RepositoryError.
 *   · 메서드는 this를 쓰지 않는 클로저로 유지합니다 ({ ...r, replaceSchedule: ... }처럼 감쌀 수 있게).
 */
import { randomUUID } from "node:crypto";
import {
  Chapter,
  Course,
  type PlanData,
  ProblemSet,
  QuestionItem,
  recordProgress,
  StudyUnit,
  Task,
  validatePlanData,
  type ValidationIssue,
} from "@swan/contracts";
import { z } from "zod";
import type { Db } from "./client";
import {
  ConflictError,
  type CourseActivityCounts,
  CourseNotDeletableError,
  NotFoundError,
  PlanValidationError,
  RepositoryError,
  RequestIdReusedError,
  ExamSetLockedError,
  ReviewBlockError,
  ScopeNotDeletableError,
  SourceNotReplaceableError,
} from "./errors";
import { Prisma } from "./generated/prisma/client";
import {
  assertExamEndOnExamDate,
  assertExamStart,
  fromIsoDate,
  iso,
  taskInclude,
  toAvailabilityWindow,
  toCalendarBusyInterval,
  toClassSlot,
  toFixedEventExclusion,
  toGoogleCalendarConnection,
  toTimetableSource,
  toManualUnavailable,
  toCoreConflict,
  toCoreConflictChoice,
  toReplanEvent,
  toChapter,
  toCourse,
  toExecutionSession,
  toHoldCandidate,
  toNumber,
  toProblemSet,
  toProgressRecord,
  toQuestionItem,
  toScheduleBlock,
  toStudyUnit,
  toTask,
  toTaskPlanMeta,
  toExamEnd,
  toIsoDate,
} from "./mappers";
import { AGENT_CALL_LOCK_NAMESPACE, type ExclusiveOptions, lockContext, lockedTransaction, NESTED_LOCK_MESSAGE, type Tx } from "./lock";
import { activeStudyIntervals, computeActiveSeconds, nextStatus } from "./timer";
import {
  AgentCallReservation,
  type AgentCallReserveResult,
  AgentCallResult,
  type AvailabilityWindow,
  type CalendarBusyInterval,
  ClassSlotInput,
  type ClassSlot,
  type TimetableSource,
  type FixedEventExclusion,
  type GoogleCalendarConnection,
  type ManualUnavailable,
  type ConflictPlan,
  CoreConflictRecord,
  type CoreConflictChoice,
  CourseCreate,
  CourseUpdate,
  type ExamSetRecord,
  type ExecutionSession,
  ExternalSourceKind,
  type HoldCandidate,
  HoldReason,
  type ProgressRecord,
  ProgressSubmission,
  ReplanEventRecord,
  ReplanSummary,
  ReplanTrigger,
  ResumeNoteUpdate,
  ReviewInput,
  type ScheduleBlockRecord,
  StudySpeedSample,
  SyllabusUploadRecord,
  TaskCompletion,
  WeeklyAvailabilitySlot,
  TaskPlanMeta,
  type TimerEventType,
  UnitWorkload,
} from "./types";

// ───────────────────────── 에러 ─────────────────────────

export * from "./errors";
export { type ExclusiveOptions, LOCK_NAMESPACE } from "./lock";

export const newId = (prefix: string) => `${prefix}_${randomUUID()}`;

const ACTIVE_SESSION_EXISTS = "이 블록에 이미 진행 중인 세션이 있습니다";
const SESSION_PROGRESS_EXISTS = "이 세션에는 이미 수행률이 기록됐습니다";
const isPrismaCode = (e: unknown, code: string) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === code;
const isUniqueViolation = (e: unknown) => isPrismaCode(e, "P2002");

type Client = Db | Tx;
/** null = 바깥(Db) 모드, 값이 있으면 그 소유자의 잠금을 잡은 트랜잭션 안 */
type Scope = { tx: Tx; ownerId: string } | null;

// ───────────────────────── 입력 스키마 ─────────────────────────

/** 순서를 지키며 중복 ID 제거 */
const uniqueInOrder = (ids: string[]) => [...new Set(ids)];

/**
 * 기존 계획에 더할 공통 스키마 데이터 (과목은 createCourse로 따로 등록).
 * 구현 가정(#122): 문항의 unit_ids·과업의 required_unit_ids에 같은 단원이 두 번 있으면(LLM 출력 등) 순서를 지키며 하나로 합쳐
 *   저장 — 의미가 같고, 그대로 두면 하위 테이블 복합 PK에서 막혀 500이 남. 공통 계약 검증(validatePlanData)은 그대로.
 */
export const PlanAdditions = z.object({
  chapters: z.array(Chapter).default([]),
  units: z.array(StudyUnit).default([]),
  problemSets: z.array(ProblemSet).default([]),
  questions: z.array(QuestionItem.transform((q) => ({ ...q, unit_ids: uniqueInOrder(q.unit_ids) }))).default([]),
  tasks: z.array(Task.transform((t) => ({ ...t, required_unit_ids: uniqueInOrder(t.required_unit_ids) }))).default([]),
  /** 새 Task마다 하나씩 필요 (구현 가정 테이블) */
  taskMeta: z.array(TaskPlanMeta).default([]),
});
export type PlanAdditions = z.input<typeof PlanAdditions>;

/**
 * 과목+종류 단위 해석 결과 교체 입력 (F02·F03, #83). 원문은 받지 않음 — 서비스가 LLM 전에 saveExternalSource로 따로 저장.
 * 구현 가정: 교체 단위는 "과목 + 종류" — 실라버스·짭라버스는 같은 단위(학습범위), 문제 목록은 따로 (Chapter·ProblemSet에 source_id 없음)
 */
export const SourceReplacement = z.discriminatedUnion("kind", [
  z.object({
    kind: ExternalSourceKind.extract(["SYLLABUS", "PSEUDO_SYLLABUS"]),
    chapters: z.array(Chapter),
    units: z.array(StudyUnit),
    /** 실라버스 해석이 돌려준 단원별 주 수(#191). 이번 결과의 단원만 가리킬 수 있고, 없으면 저장하지 않음 */
    workloads: z.array(UnitWorkload).default([]),
  }),
  z.object({
    kind: ExternalSourceKind.extract(["RECALL_PROBLEM_LIST"]),
    problemSets: z.array(ProblemSet),
    questions: z.array(QuestionItem),
  }),
]);
export type SourceReplacement = z.input<typeof SourceReplacement>;

const WindowInput = z
  .object({ start: z.iso.datetime({ offset: true }), end: z.iso.datetime({ offset: true }) })
  .refine((w) => new Date(w.start) < new Date(w.end), "시작 시각이 종료 시각보다 빨라야 합니다")
  // 구현 가정(#233): 가용·불가 구간 하나는 최대 366일 — 잘못된 긴 구간 하나로 재계획이 느려지지 않게
  .refine((w) => new Date(w.end).getTime() - new Date(w.start).getTime() <= 366 * 86_400_000, "구간 하나는 366일을 넘을 수 없습니다");
export type WindowInput = z.input<typeof WindowInput>;
/** 캘린더 바쁜 구간 입력 (#210): 구간 + 선택 제목·이벤트 키 */
const CalendarBusyInput = z
  .object({
    start: z.iso.datetime({ offset: true }),
    end: z.iso.datetime({ offset: true }),
    title: z.string().max(500).nullish(),
    event_key: z.string().max(500).nullish(),
  })
  .refine((w) => new Date(w.start) < new Date(w.end), "시작 시각이 종료 시각보다 빨라야 합니다");
export type CalendarBusyInput = z.input<typeof CalendarBusyInput>;

/**
 * 두 과업 쌍을 순서와 무관하게 다루기 위한 정렬 (core_conflict_choice의 task_a_id < task_b_id).
 * JS 문자열 비교(UTF-16 코드 단위) — ID는 ASCII라 DB CHECK의 COLLATE "C"(바이트 순)와 같은 순서.
 */
function sortedPair([x, y]: readonly [string, string]): [string, string] {
  return x < y ? [x, y] : [y, x];
}
const pairKey = (ids: readonly string[]) => sortedPair([ids[0]!, ids[1]!]).join("\u0000");

/** 요일·시작 순 (같은 입력이면 같은 순서) */
async function listWeekly(db: Pick<Db, "weeklyAvailabilitySlot">, ownerId: string): Promise<WeeklyAvailabilitySlot[]> {
  const rows = await db.weeklyAvailabilitySlot.findMany({
    where: { user_id: ownerId },
    orderBy: [{ weekday: "asc" }, { start_minute: "asc" }, { end_minute: "asc" }],
    select: { weekday: true, start_minute: true, end_minute: true },
  });
  return rows.map((r) => WeeklyAvailabilitySlot.parse(r));
}

const BlockInput = z.object({
  task_id: z.string().min(1),
  start: z.iso.datetime({ offset: true }),
  end: z.iso.datetime({ offset: true }),
  split_index: z.number().int().min(0),
});
const HoldInput = z.object({ task_id: z.string().min(1), reason: HoldReason });

export interface ReplaceScheduleInput {
  now: string;
  blocks: z.input<typeof BlockInput>[];
  holds: z.input<typeof HoldInput>[];
}

/** 과목 수정 결과: 재계획이 필요한지 서비스가 판단하도록 수정 전 값도 돌려줌 */
export interface CourseUpdateResult {
  before: Course;
  course: Course;
  /** 시험 종료 시각 수정 전·후 (#146, DB 전용, UTC ISO 또는 null) */
  before_exam_end_at: string | null;
  exam_end_at: string | null;
  exam_start_at: string | null;
}

/** 과목의 실행 기록·블록 수 (조회) */
export type CourseActivity = CourseActivityCounts;

/** 교체로 지운(지울) 해석 결과 행 수 */
export interface SourceRemovedCounts {
  chapters: number;
  units: number;
  problem_sets: number;
  questions: number;
}

export interface SourceReplaceResult {
  /** 지운 행 수 (교체 전 그 과목 데이터). kept_existing이면 모두 0 */
  removed: SourceRemovedCounts;
  /** 해석 결과가 비어 있어 기존 데이터를 지우지 않았음 (지울 기존 데이터가 있었을 때만 true) */
  kept_existing: boolean;
  plan: PlanData;
}

export interface ProgressResult {
  task: Task;
  record: ProgressRecord;
  /** 같은 request_id가 이미 적용돼 있어 아무것도 바꾸지 않았음 */
  duplicate: boolean;
}

/** 하루 정리 결과 (#88). items는 요청 순서 */
export interface ReviewResult {
  request_id: string;
  /** 같은 request_id·같은 내용이 이미 적용돼 있어 아무것도 바꾸지 않았음 */
  duplicate: boolean;
  items: { block_id: string; task_id: string; record: ProgressRecord }[];
}

/** 하루 정리 판정용: 배정에 연결된 수행률 기록의 배정·수행률 (조회 전용) */
export interface ReviewMark {
  block_id: string;
  progress_percent: number;
}

/** 하루 정리 항목 기록의 request_id (progress_record.request_id는 전역 유일 — block_id가 전역 유일이라 사용자 간 충돌 없음) */
export const reviewItemRequestId = (requestId: string, blockId: string) => `${requestId}#${blockId}`;

// ───────────────────────── 자료 교체 규칙 (F02·F03, #83) ─────────────────────────

type ReplacedRows = Pick<PlanData, "chapters" | "units" | "problemSets" | "questions">;

/**
 * 같은 과목+종류를 다시 제출했을 때 지워질 행(removed)과 남는 계획(kept)으로 나눕니다 (순수 함수, 서비스·저장소 공용).
 *  - 실라버스·짭라버스: 그 과목의 챕터·단원 + 문제 자료·문항
 *    구현 가정(이슈 #83이 고르라고 한 항목): 문항은 옛 단원에 묶여 있어 남길 수 없으므로 문제 목록도 함께 지움 (409 아님)
 *  - 문제 목록: 그 과목의 문제 자료·문항 (단원은 연결 대상이라 남김)
 * 다른 과목 데이터·블록은 그대로 kept에 남습니다.
 */
export function splitForReplacement(plan: PlanData, courseId: string, kind: ExternalSourceKind, examSetIds: ReadonlySet<string> = new Set()): { removed: ReplacedRows; kept: PlanData } {
  const syllabus = kind !== "RECALL_PROBLEM_LIST";
  const chapters = syllabus ? plan.chapters.filter((c) => c.course_id === courseId) : [];
  const chapterIds = new Set(chapters.map((c) => c.chapter_id));
  const units = plan.units.filter((u) => chapterIds.has(u.chapter_id));
  // #228: 문제 목록을 다시 내도 직접 입력한 기출(exam_set)은 지우지 않음. 실라버스를 다시 내면 옛 단원을 가리키므로 함께 지움
  const problemSets = plan.problemSets.filter((p) => p.course_id === courseId && (syllabus || !examSetIds.has(p.problem_set_id)));
  const setIds = new Set(problemSets.map((p) => p.problem_set_id));
  const questions = plan.questions.filter((q) => setIds.has(q.problem_set_id));
  const unitIds = new Set(units.map((u) => u.unit_id));
  return {
    removed: { chapters, units, problemSets, questions },
    kept: {
      courses: plan.courses,
      chapters: plan.chapters.filter((c) => !chapterIds.has(c.chapter_id)),
      units: plan.units.filter((u) => !unitIds.has(u.unit_id)),
      problemSets: plan.problemSets.filter((p) => !setIds.has(p.problem_set_id)),
      questions: plan.questions.filter((q) => !setIds.has(q.problem_set_id)),
      tasks: plan.tasks,
    },
  };
}

export const countRemoved = (r: ReplacedRows): SourceRemovedCounts => ({
  chapters: r.chapters.length,
  units: r.units.length,
  problem_sets: r.problemSets.length,
  questions: r.questions.length,
});

/** 지울 행이 하나라도 있는지 (교체 대상 = 챕터·문제 자료. 단원·문항은 그 아래에 딸림) */
export const hasReplacementTargets = (r: ReplacedRows) => r.chapters.length + r.problemSets.length > 0;

/**
 * 해석 결과가 비었는지. 구현 가정: 입력 배열이 모두 비었을 때만 빈 결과 — 실라버스는 챕터·단원 모두 0개,
 * 문제 목록은 문제 자료·문항 모두 0개. 빈 결과면 기존 데이터를 지우지 않음(파싱 실패로 학습범위가 사라지는 사고 방지).
 * 챕터만 있고 단원이 0개인 결과, 문제 자료만 있고 문항이 0개인 결과는 빈 결과가 아님 — 정상 교체·추가 경로로
 * 저장해 응답(에이전트 결과)과 DB가 어긋나지 않게 함 (이전 savePlanAdditions도 단원 없는 챕터를 저장했음).
 */
export const isEmptyReplacement = (input: SourceReplacement) =>
  input.kind === "RECALL_PROBLEM_LIST"
    ? input.problemSets.length === 0 && input.questions.length === 0
    : input.chapters.length === 0 && input.units.length === 0;

/**
 * 교체 허용 판정 (#80 과목 삭제와 같은 규칙·순서): 실행 기록 먼저(COURSE_HAS_RECORDS) → 블록(COURSE_HAS_BLOCKS).
 * 구현 가정(이슈 #83 제안): 블록·실행 기록이 있는 과목은 교체 거부. 지울 행이 있을 때만 부름 — 지울 것이 없으면(예: 계획 후
 * 문제 목록 첫 제출) 기존 행을 건드리지 않아 고아 참조·배정 영향이 없으므로 지금처럼 더함.
 */
export function assertSourceReplaceable(c: CourseActivity): void {
  if (c.sessions + c.progress_records > 0) throw new SourceNotReplaceableError("COURSE_HAS_RECORDS", c);
  if (c.tasks > 0) throw new SourceNotReplaceableError("COURSE_HAS_BLOCKS", c);
}

/** 과목의 실행 기록(세션·수행률 기록)·블록 수. 소유 확인은 부르는 쪽에서 */
async function courseActivityWith(c: Client, courseId: string): Promise<CourseActivity> {
  const ofCourse = { task: { course_id: courseId } };
  const [sessions, progress_records, tasks] = await Promise.all([
    c.executionSession.count({ where: ofCourse }),
    c.progressRecord.count({ where: ofCourse }),
    c.task.count({ where: { course_id: courseId } }),
  ]);
  return { sessions, progress_records, tasks };
}

/** 검증을 마친 공통 스키마 행을 넣음 (savePlanAdditions·replaceCourseSource 공용, 같은 트랜잭션 안에서만) */
async function insertPlanRows(tx: Tx, add: z.output<typeof PlanAdditions>): Promise<void> {
  // 한 번에 만든 행도 입력 순서를 보존하도록 created_at을 1ms씩 늘려 저장 (조회는 created_at 순)
  const base = Date.now();
  const at = (i: number) => new Date(base + i);
  if (add.chapters.length) await tx.chapter.createMany({ data: add.chapters.map((c, i) => ({ ...c, created_at: at(i) })) });
  if (add.units.length) await tx.studyUnit.createMany({ data: add.units });
  if (add.problemSets.length) await tx.problemSet.createMany({ data: add.problemSets.map((p, i) => ({ ...p, created_at: at(i) })) });
  if (add.questions.length) {
    await tx.questionItem.createMany({
      data: add.questions.map(({ unit_ids: _, ...q }) => q),
    });
    await tx.questionItemUnit.createMany({
      data: add.questions.flatMap((q) => q.unit_ids.map((unit_id, position) => ({ question_id: q.question_id, unit_id, position }))),
    });
  }
  if (add.tasks.length) {
    // review_anchor_task_id가 같은 묶음의 다른 Task를 가리킬 수 있어 먼저 비운 채로 만든 뒤 채웁니다
    await tx.task.createMany({
      data: add.tasks.map((t, i) => ({
        created_at: at(i),
        task_id: t.task_id,
        series_id: t.series_id,
        course_id: t.course_id,
        activity: t.activity,
        round_no: t.round_no,
        tier: t.tier,
        remaining_percent: new Prisma.Decimal(t.remaining_percent),
        resume_note: t.resume_note,
      })),
    });
    for (const t of add.tasks) {
      if (t.review_anchor_task_id) {
        await tx.task.update({ where: { task_id: t.task_id }, data: { review_anchor_task_id: t.review_anchor_task_id } });
      }
    }
    await tx.taskRequiredUnit.createMany({
      data: add.tasks.flatMap((t) => t.required_unit_ids.map((unit_id, position) => ({ task_id: t.task_id, unit_id, position }))),
    });
    await tx.taskItem.createMany({
      data: add.tasks.flatMap((t) =>
        t.items.map((i) => ({ item_id: i.item_id, task_id: i.task_id, scope_kind: i.scope_ref.kind, scope_id: i.scope_ref.id, order: i.order })),
      ),
    });
    await tx.taskPlanMeta.createMany({ data: add.taskMeta });
  }
}

// ───────────────────────── 저장소 ─────────────────────────

function buildRepository(db: Db, scope: Scope) {
  /** 모든 조회는 c로 (잠금 안이면 같은 트랜잭션) */
  const c: Client = scope?.tx ?? db;
  /** 여러 문장을 원자적으로: 바깥이면 새 트랜잭션, 잠금 안이면 그 트랜잭션 그대로 */
  const inTx = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => (scope ? fn(scope.tx) : db.$transaction(fn));
  /** 소유자 잠금이 필요한 쓰기: 바깥이면 잠금 트랜잭션을 새로, 잠금 안이면 같은 소유자인지만 확인 */
  /**
   * 구현 가정(#212 리뷰): 끝난 지 2일이 넘은 고정 일정 지우기 기록은 정리 — 재계획은 지난 시간을 쓰지 않음
   * (수업은 어제부터 펼치므로 하루 여유를 더 둠). 지우기·동기화처럼 쓰기 경로에서 호출자가 now를 줄 때만.
   */
  const pruneExclusions = async (tx: Tx, ownerId: string, now: string | undefined) => {
    if (!now) return;
    await tx.fixedEventExclusion.deleteMany({ where: { user_id: ownerId, end_at: { lt: new Date(Date.parse(now) - 2 * 86_400_000) } } });
  };

  const exclusive = async <T>(ownerId: string, fn: (tx: Tx) => Promise<T>): Promise<T> => {
    if (!scope) return lockedTransaction(db, ownerId, fn);
    if (scope.ownerId !== ownerId) throw new RepositoryError("잠금을 잡은 사용자와 다른 사용자의 데이터는 쓸 수 없습니다");
    return fn(scope.tx);
  };

  const courseWhere = (ownerId: string) => ({ course: { owner_id: ownerId } });

  async function assertTaskOwned(tx: Tx, ownerId: string, taskId: string) {
    const t = await tx.task.findFirst({ where: { task_id: taskId, ...courseWhere(ownerId) }, include: taskInclude });
    if (!t) throw new NotFoundError(`블록(${taskId})을 찾을 수 없습니다`);
    return t;
  }

  /**
   * 수행률 한 건 적용 (submitProgress·submitReview 공용, 같은 트랜잭션 안에서만): recordProgress(= applyProgress + 메모 유지)
   * → 기록 생성 → 낙관적 갱신 → 재조회. 완료(잔여 0)·세션·배정 확인은 부르는 쪽에서 먼저 함.
   */
  async function applyProgressTx(
    tx: Tx,
    before: Task,
    s: {
      request_id: string;
      session_id: string | null;
      block_id: string | null;
      review_request_id: string | null;
      progress_percent: number;
      note: string | null;
    },
  ): Promise<{ task: Task; record: ProgressRecord }> {
    const taskId = before.task_id;
    const after = recordProgress(before, { task_id: taskId, progress_percent: s.progress_percent, note: s.note });

    const record = await tx.progressRecord.create({
      data: {
        record_id: newId("prg"),
        request_id: s.request_id,
        task_id: taskId,
        session_id: s.session_id,
        block_id: s.block_id,
        review_request_id: s.review_request_id,
        progress_percent: s.progress_percent,
        remaining_before: new Prisma.Decimal(before.remaining_percent),
        remaining_after: new Prisma.Decimal(after.remaining_percent),
        note: s.note?.trim() || null,
      },
    });
    // 갱신 전 잔여율이 그대로일 때만 갱신 (낙관적 동시성 제어 — 잠금을 거치지 않는 경로 대비)
    const { count } = await tx.task.updateMany({
      where: { task_id: taskId, remaining_percent: new Prisma.Decimal(before.remaining_percent) },
      // 메모가 있는 응답일 때만 resume_note를 씀. 메모 없는 응답이 트랜잭션 시작 때 읽은 옛 메모를 다시 써서
      // 그사이 메모 수정 API(updateResumeNote)로 저장한 메모를 덮어쓰지 않게 함 (결정적 재현이 어려워 경합 테스트는 생략).
      // 구현 가정: 메모가 있는 응답과 메모 수정이 동시에 오면 나중 커밋이 이김 (둘 다 사용자가 명시한 메모)
      data: {
        remaining_percent: new Prisma.Decimal(after.remaining_percent),
        ...(s.note?.trim() ? { resume_note: after.resume_note } : {}),
      },
    });
    if (count !== 1) throw new ConflictError("다른 수행률 응답이 먼저 적용됐습니다. 새로고침 후 다시 입력하세요");

    const fresh = await tx.task.findUniqueOrThrow({ where: { task_id: taskId }, include: taskInclude });
    return { task: toTask(fresh), record: toProgressRecord(record) };
  }

  /** 생성 순(같은 시각이면 ID 순)으로 정렬해 갱신 후에도 순서가 흔들리지 않게 함 */
  async function loadPlanDataWith(tx: Tx, ownerId: string): Promise<PlanData> {
    const courses = await tx.course.findMany({ where: { owner_id: ownerId }, orderBy: { created_at: "asc" } });
    const ids = courses.map((c) => c.course_id);
    const [chapters, units, problemSets, questions, tasks] = await Promise.all([
      tx.chapter.findMany({ where: { course_id: { in: ids } }, orderBy: [{ created_at: "asc" }, { chapter_id: "asc" }] }),
      tx.studyUnit.findMany({ where: { chapter: { course_id: { in: ids } } }, orderBy: [{ display_order: "asc" }, { unit_id: "asc" }] }),
      tx.problemSet.findMany({ where: { course_id: { in: ids } }, orderBy: [{ created_at: "asc" }, { problem_set_id: "asc" }] }),
      tx.questionItem.findMany({ where: { problem_set: { course_id: { in: ids } } }, include: { unit_links: true }, orderBy: [{ problem_set_id: "asc" }, { label: "asc" }] }),
      tx.task.findMany({ where: { course_id: { in: ids } }, include: taskInclude, orderBy: [{ created_at: "asc" }, { task_id: "asc" }] }),
    ]);
    return {
      courses: courses.map(toCourse),
      chapters: chapters.map(toChapter),
      units: units.map(toStudyUnit),
      problemSets: problemSets.map(toProblemSet),
      questions: questions.map(toQuestionItem),
      tasks: tasks.map(toTask),
    };
  }

  return {
    // ── 사용자 (구현 가정: 데모 사용자) ──
    async ensureUser(userId: string, displayName: string): Promise<void> {
      await c.appUser.upsert({ where: { user_id: userId }, update: {}, create: { user_id: userId, display_name: displayName } });
    },

    /** 데모 초기화: 사용자의 과목·가용시간·배정을 모두 지움 (하위 데이터는 연쇄 삭제). 재계획과 겹치지 않게 소유자 잠금 */
    async resetUserData(userId: string): Promise<void> {
      await exclusive(userId, async (tx) => {
        await tx.scheduleBlock.deleteMany({ where: { user_id: userId } });
        await tx.availabilityWindow.deleteMany({ where: { user_id: userId } });
        await tx.calendarBusyInterval.deleteMany({ where: { user_id: userId } });
        await tx.manualUnavailable.deleteMany({ where: { user_id: userId } });
        await tx.coreConflict.deleteMany({ where: { owner_id: userId } });
        await tx.coreConflictChoice.deleteMany({ where: { owner_id: userId } });
        await tx.weeklyAvailabilitySlot.deleteMany({ where: { user_id: userId } });
        await tx.classSlot.deleteMany({ where: { user_id: userId } });
        await tx.timetableSource.deleteMany({ where: { user_id: userId } });
        await tx.googleCalendarConnection.deleteMany({ where: { user_id: userId } });
        await tx.fixedEventExclusion.deleteMany({ where: { user_id: userId } });
        // 구현 가정(#238): 재계획 이력도 지움 — 초기화 뒤 남은 이력은 지워진 과업 ID만 가리킴. 사용자 삭제는 FK cascade로도 지워짐
        await tx.replanEvent.deleteMany({ where: { user_id: userId } });
        await tx.course.deleteMany({ where: { owner_id: userId } });
      });
    },

    // ── 2번 Course (F01) ──
    /** 과목 등록. exam_end_at(#146)은 선택 — 시험일과 날짜가 맞지 않으면 ZodError(400). 응답은 공통 Course 그대로 */
    async createCourse(ownerId: string, input: CourseCreate): Promise<Course> {
      const parsed = CourseCreate.parse(input);
      const examEnd = parsed.exam_end_at ? new Date(parsed.exam_end_at) : null;
      const examStart = parsed.exam_start_at ? new Date(parsed.exam_start_at) : null;
      assertExamEndOnExamDate(parsed.exam_date, examEnd);
      assertExamStart(parsed.exam_date, examStart, examEnd);
      const row = await c.course.create({
        data: {
          course_id: newId("course"),
          owner_id: ownerId,
          name: parsed.name,
          exam_date: fromIsoDate(parsed.exam_date),
          priority_level: parsed.priority_level,
          exam_end_at: examEnd,
          exam_start_at: examStart,
        },
      });
      return toCourse(row);
    },

    /**
     * 과목별 시험 종료 시각 (#146): course_id → UTC ISO. 값이 있는 과목만 담음.
     * 구현 가정(누락값 정책): 종료 시각이 없는 과목은 빠짐 → 스케줄러는 그 과목의 시험일 공용 차단을 만들지 않음(예시 시각을 넣지 않음).
     */
    async listExamEnds(ownerId: string): Promise<Record<string, string>> {
      const rows = await c.course.findMany({
        where: { owner_id: ownerId, exam_end_at: { not: null } },
        select: { course_id: true, exam_end_at: true },
        orderBy: { created_at: "asc" },
      });
      return Object.fromEntries(rows.map((r) => [r.course_id, r.exam_end_at!.toISOString()]));
    },

    /** 과목별 시험 시작 시각 (#146, 화면 표시용): course_id → UTC ISO. 값이 있는 과목만 */
    async listExamStarts(ownerId: string): Promise<Record<string, string>> {
      const rows = await c.course.findMany({ where: { owner_id: ownerId, exam_start_at: { not: null } }, select: { course_id: true, exam_start_at: true }, orderBy: { created_at: "asc" } });
      return Object.fromEntries(rows.map((r) => [r.course_id, r.exam_start_at!.toISOString()]));
    },

    async listCourses(ownerId: string): Promise<Course[]> {
      const rows = await c.course.findMany({ where: { owner_id: ownerId }, orderBy: { created_at: "asc" } });
      return rows.map(toCourse);
    },

    async getCourse(ownerId: string, courseId: string): Promise<Course> {
      const row = await c.course.findFirst({ where: { course_id: courseId, owner_id: ownerId } });
      if (!row) throw new NotFoundError(`과목(${courseId})을 찾을 수 없습니다`);
      return toCourse(row);
    },

    /**
     * 과목 수정 (F01). 보낸 필드만 바꿈. 시험일·중요도는 재계획 입력이라 소유자 잠금 안에서 처리(exclusive, #84).
     * 다른 사용자·없는 과목은 NotFoundError(404, 존재 여부를 드러내지 않음).
     */
    async updateCourse(ownerId: string, courseId: string, patch: CourseUpdate): Promise<CourseUpdateResult> {
      // 라우트 밖에서 불려도 기본값 없이 검증
      const p = CourseUpdate.parse(patch);
      return exclusive(ownerId, async (tx) => {
        const row = await tx.course.findFirst({ where: { course_id: courseId, owner_id: ownerId } });
        if (!row) throw new NotFoundError(`과목(${courseId})을 찾을 수 없습니다`);
        const examDate = p.exam_date !== undefined ? fromIsoDate(p.exam_date) : row.exam_date;
        const examEnd = p.exam_end_at !== undefined ? (p.exam_end_at === null ? null : new Date(p.exam_end_at)) : row.exam_end_at;
        // 시험일만 바꿔도 저장된 종료 시각이 새 시험일과 맞는지 확인 (#146)
        assertExamEndOnExamDate(toIsoDate(examDate), examEnd);
        // 종료 시각을 지우면 시작 시각도 함께 지움 (시작만 남으면 뜻이 없음)
        const examStart = p.exam_start_at !== undefined ? (p.exam_start_at === null ? null : new Date(p.exam_start_at)) : examEnd === null ? null : row.exam_start_at;
        assertExamStart(toIsoDate(examDate), examStart, examEnd);
        const updated = await tx.course.update({
          where: { course_id: courseId },
          data: {
            ...(p.name !== undefined ? { name: p.name } : {}),
            ...(p.exam_date !== undefined ? { exam_date: examDate } : {}),
            ...(p.priority_level !== undefined ? { priority_level: p.priority_level } : {}),
            ...(p.exam_end_at !== undefined ? { exam_end_at: examEnd } : {}),
            exam_start_at: examStart,
          },
        });
        return {
          before: toCourse(row),
          course: toCourse(updated),
          before_exam_end_at: toExamEnd(row.exam_end_at),
          exam_end_at: toExamEnd(updated.exam_end_at),
          exam_start_at: toExamEnd(updated.exam_start_at),
        };
      });
    },

    /**
     * 과목 삭제 (F01). 지운 과목을 돌려줌.
     * 구현 가정(이슈 #80 제안대로): 블록·실행 기록이 없는 과목만 삭제. 판정은 실행 기록을 먼저 봄 →
     *  - 실행 기록 = 이 과목 Task에 붙은 ExecutionSession(상태 무관, TimerEvent는 세션에 딸림) 또는 ProgressRecord(세션 유무 무관)
     *    → CourseNotDeletableError("COURSE_HAS_RECORDS")
     *  - 기록은 없고 블록(Task)만 있음 → CourseNotDeletableError("COURSE_HAS_BLOCKS")
     *  - 둘 다 없으면 학습범위(챕터·단원)·문제 자료·외부 AI 원문을 연쇄 삭제(onDelete: Cascade). 블록이 없으므로 배정·보류 후보도 없음
     * 확인과 삭제가 같은 소유자 잠금 트랜잭션 → 확인 뒤 블록 저장(savePlanAdditions)·타이머 시작·수행률 제출이 끼어들 수 없음
     * (그 쓰기들도 모두 같은 잠금을 잡음).
     * TODO(백엔드 파트): 블록·기록이 있는 과목도 숨기고 싶다는 요구가 생기면 소프트 삭제(archived_at)로 전환
     */
    async deleteCourse(ownerId: string, courseId: string): Promise<Course> {
      return exclusive(ownerId, async (tx) => {
        const row = await tx.course.findFirst({ where: { course_id: courseId, owner_id: ownerId } });
        if (!row) throw new NotFoundError(`과목(${courseId})을 찾을 수 없습니다`);
        const counts = await courseActivityWith(tx, courseId);
        if (counts.sessions + counts.progress_records > 0) throw new CourseNotDeletableError("COURSE_HAS_RECORDS", counts);
        if (counts.tasks > 0) throw new CourseNotDeletableError("COURSE_HAS_BLOCKS", counts);
        await tx.course.delete({ where: { course_id: courseId } });
        return toCourse(row);
      });
    },

    // ── 외부 AI 아웃풋 원문 (구현 가정) ──
    async saveExternalSource(ownerId: string, courseId: string, kind: ExternalSourceKind, rawText: string): Promise<string> {
      ExternalSourceKind.parse(kind);
      const text = z.string().trim().min(1, "붙여넣은 텍스트가 비어 있습니다").parse(rawText);
      const course = await c.course.findFirst({ where: { course_id: courseId, owner_id: ownerId } });
      if (!course) throw new NotFoundError(`과목(${courseId})을 찾을 수 없습니다`);
      try {
        const row = await c.externalSource.create({ data: { source_id: newId("src"), course_id: courseId, kind, raw_text: text } });
        return row.source_id;
      } catch (e) {
        // 잠금 없는 한 행 INSERT라, 확인 뒤 과목 삭제(deleteCourse)가 먼저 커밋되면 FK 위반(P2003) → 500이 아닌 404
        if (isPrismaCode(e, "P2003")) throw new NotFoundError(`과목(${courseId})을 찾을 수 없습니다`);
        throw e;
      }
    },

    /**
     * 실제 실라버스 파일 업로드의 원본 기록 (#168). 종류는 SYLLABUS 고정, 파일은 메타데이터만(SyllabusUploadRecord).
     * saveExternalSource와 같이 잠금 없이 LLM 전에 저장 — 해석이 실패해도 남음. 과목이 없거나 남의 것이면 NotFoundError
     */
    async saveSyllabusUpload(ownerId: string, courseId: string, record: SyllabusUploadRecord): Promise<string> {
      const { files, text, exam_scope } = SyllabusUploadRecord.parse(record);
      const course = await c.course.findFirst({ where: { course_id: courseId, owner_id: ownerId } });
      if (!course) throw new NotFoundError(`과목(${courseId})을 찾을 수 없습니다`);
      try {
        const row = await c.externalSource.create({
          data: {
            source_id: newId("src"),
            course_id: courseId,
            kind: "SYLLABUS",
            raw_text: text,
            exam_scope,
            files: { create: files.map((f, position) => ({ position, ...f })) },
          },
        });
        return row.source_id;
      } catch (e) {
        if (isPrismaCode(e, "P2003")) throw new NotFoundError(`과목(${courseId})을 찾을 수 없습니다`);
        throw e;
      }
    },

    /**
     * 과목의 가장 최근 실라버스 계열 원본(#221 리뷰, #187 결정성): 같은 내용을 다시 올렸는지 확인하는 데 씀.
     * 파일은 SHA-256만(올린 순서), 텍스트·시험범위는 저장된 값 그대로. 없으면 null
     */
    async latestSyllabusSource(
      ownerId: string,
      courseId: string,
    ): Promise<{ kind: ExternalSourceKind; files: string[]; text: string | null; exam_scope: string | null } | null> {
      const row = await c.externalSource.findFirst({
        where: { course_id: courseId, course: { owner_id: ownerId }, kind: { in: ["SYLLABUS", "PSEUDO_SYLLABUS"] } },
        orderBy: [{ created_at: "desc" }, { source_id: "desc" }],
        include: { files: { orderBy: { position: "asc" } } },
      });
      return row ? { kind: row.kind, files: row.files.map((f) => f.sha256), text: row.raw_text, exam_scope: row.exam_scope } : null;
    },

    /** 과목의 실행 기록·블록 수 (조회, 잠금 없음 — 자료 재제출의 잠금 밖 빠른 확인용). 다른 사용자·없는 과목은 NotFoundError */
    async courseActivity(ownerId: string, courseId: string): Promise<CourseActivity> {
      const course = await c.course.findFirst({ where: { course_id: courseId, owner_id: ownerId } });
      if (!course) throw new NotFoundError(`과목(${courseId})을 찾을 수 없습니다`);
      return courseActivityWith(c, courseId);
    },

    /**
     * 같은 과목+종류의 해석 결과 교체 (F02·F03, #83). 소유자 잠금 안에서(exclusive) 한 트랜잭션으로:
     *  1) 과목 소유 확인(404)
     *  2) 최신 계획에서 지울 행을 다시 셈(splitForReplacement). 해석 결과가 비면(입력 배열 모두 0개) 지우지 않음(구현 가정, kept_existing)
     *  3) 지울 행이 있으면 실행 기록 → 블록 순으로 재확인(409 SourceNotReplaceableError). 지울 행이 없으면 지금처럼 더함
     *  4) 소속 확인: 새 챕터·자료는 이 과목, 새 단원은 새 챕터에만, 새 문항은 새 자료에만 (아니면 PlanValidationError)
     *  5) (남는 계획 + 새 결과)에 validatePlanData — 쓰기 전에 메모리에서 검증해 실패하면 아무것도 쓰지 않음(422)
     *  6) 문제 자료 삭제(→ 문항·문항-단원 연쇄) → (실라버스면) 챕터 삭제(→ 단원 연쇄) → 새 행 삽입
     * 지울 수 있는 과목엔 블록이 없어 TaskItem.scope_id 고아·배정 영향이 없음 → 재계획 불필요.
     * 원문(external_source)은 다루지 않음(지우지 않음). 어느 단계가 실패해도 롤백되어 이전 데이터 그대로.
     */
    async replaceCourseSource(ownerId: string, courseId: string, input: SourceReplacement): Promise<SourceReplaceResult> {
      const inp = SourceReplacement.parse(input);
      return exclusive(ownerId, async (tx) => {
        const course = await tx.course.findFirst({ where: { course_id: courseId, owner_id: ownerId } });
        if (!course) throw new NotFoundError(`과목(${courseId})을 찾을 수 없습니다`);
        const existing = await loadPlanDataWith(tx, ownerId);
        const examSetIds = new Set((await tx.examSet.findMany({ where: { problem_set: { course_id: courseId } }, select: { problem_set_id: true } })).map((e) => e.problem_set_id));
        const { removed, kept } = splitForReplacement(existing, courseId, inp.kind, examSetIds);
        const zero = countRemoved({ chapters: [], units: [], problemSets: [], questions: [] });

        if (isEmptyReplacement(inp)) {
          // 구현 가정: 빈 해석 결과는 기존 데이터를 그대로 둠 (원문은 서비스가 이미 저장)
          return { removed: zero, kept_existing: hasReplacementTargets(removed), plan: existing };
        }
        if (hasReplacementTargets(removed)) assertSourceReplaceable(await courseActivityWith(tx, courseId));

        const add =
          inp.kind === "RECALL_PROBLEM_LIST"
            ? PlanAdditions.parse({ problemSets: inp.problemSets, questions: inp.questions })
            : PlanAdditions.parse({ chapters: inp.chapters, units: inp.units });
        const issues: ValidationIssue[] = [];
        const newChapterIds = new Set(add.chapters.map((ch) => ch.chapter_id));
        const newSetIds = new Set(add.problemSets.map((p) => p.problem_set_id));
        for (const ch of add.chapters) {
          if (ch.course_id !== courseId) issues.push({ code: "CROSS_COURSE_REF", id: ch.chapter_id, message: "교체할 과목이 아닌 과목의 챕터입니다" });
        }
        for (const u of add.units) {
          if (!newChapterIds.has(u.chapter_id)) issues.push({ code: "MISSING_REF", id: u.unit_id, message: "단원이 이번 해석 결과의 챕터에 속하지 않습니다" });
        }
        for (const p of add.problemSets) {
          if (p.course_id !== courseId) issues.push({ code: "CROSS_COURSE_REF", id: p.problem_set_id, message: "교체할 과목이 아닌 과목의 문제 자료입니다" });
        }
        for (const q of add.questions) {
          if (!newSetIds.has(q.problem_set_id)) issues.push({ code: "MISSING_REF", id: q.question_id, message: "문항이 이번 해석 결과의 문제 자료에 속하지 않습니다" });
        }
        const workloads = inp.kind === "RECALL_PROBLEM_LIST" ? [] : inp.workloads;
        const newUnitIds = new Set(add.units.map((u) => u.unit_id));
        const seenWorkloads = new Set<string>();
        for (const w of workloads) {
          if (!newUnitIds.has(w.unit_id)) issues.push({ code: "MISSING_REF", id: w.unit_id, message: "단원 분량 근거가 이번 해석 결과의 단원을 가리키지 않습니다" });
          if (seenWorkloads.has(w.unit_id)) issues.push({ code: "DUPLICATE_ID", id: w.unit_id, message: "같은 단원의 분량 근거가 두 번 있습니다" });
          seenWorkloads.add(w.unit_id);
        }
        const next: PlanData = {
          ...kept,
          chapters: [...kept.chapters, ...add.chapters],
          units: [...kept.units, ...add.units],
          problemSets: [...kept.problemSets, ...add.problemSets],
          questions: [...kept.questions, ...add.questions],
        };
        issues.push(...validatePlanData(next));
        if (issues.length > 0) throw new PlanValidationError(issues);

        // 문제 자료를 먼저 지워 단원 링크가 0개인 문항이 남지 않게 함 (QuestionItem.unit_ids는 1개 이상)
        if (removed.problemSets.length) await tx.problemSet.deleteMany({ where: { problem_set_id: { in: removed.problemSets.map((p) => p.problem_set_id) } } });
        // 옛 단원의 분량 근거(unit_workload)는 단원과 함께 연쇄 삭제됨
        if (removed.chapters.length) await tx.chapter.deleteMany({ where: { course_id: courseId } });
        await insertPlanRows(tx, add);
        if (workloads.length) await tx.unitWorkload.createMany({ data: workloads });
        return { removed: countRemoved(removed), kept_existing: false, plan: await loadPlanDataWith(tx, ownerId) };
      });
    },

    /**
     * 대단원·중단원 이름 바꾸기 (F02, #229). ID·순서는 그대로 — 과업 이름(scope_labels)은 단원 이름에서 다시 만들어지므로 함께 바뀜.
     * 다른 사용자·다른 과목의 행이면 404. 블록·실행 기록이 있어도 허용(참조 ID가 바뀌지 않음).
     */
    async renameScope(ownerId: string, courseId: string, input: { kind: "CHAPTER" | "UNIT"; id: string; name: string }): Promise<PlanData> {
      const name = z.string().trim().min(1, "이름이 비어 있습니다").max(200, "이름은 200자 이하로 적어 주세요").parse(input.name);
      return exclusive(ownerId, async (tx) => {
        if (input.kind === "CHAPTER") {
          const { count } = await tx.chapter.updateMany({ where: { chapter_id: input.id, course_id: courseId, course: { owner_id: ownerId } }, data: { name } });
          if (count !== 1) throw new NotFoundError(`대단원(${input.id})을 찾을 수 없습니다`);
        } else {
          const { count } = await tx.studyUnit.updateMany({ where: { unit_id: input.id, chapter: { course_id: courseId, course: { owner_id: ownerId } } }, data: { name } });
          if (count !== 1) throw new NotFoundError(`중단원(${input.id})을 찾을 수 없습니다`);
        }
        return loadPlanDataWith(tx, ownerId);
      });
    },

    /**
     * 대단원·중단원 지우기 (F02, #229). 대단원을 지우면 그 안의 중단원도 함께.
     *  - 블록·실행 기록이 있는 과목이면 409(ScopeNotDeletableError) — 구현 가정, 이슈 #229 제안
     *  - 지운 중단원에만 연결된 문항은 함께 지우고(문항의 unit_ids는 1개 이상), 문항이 모두 사라진 문제 자료도 지움
     *  - 중단원이 모두 사라진 대단원도 지움
     *  - 남는 계획에 validatePlanData를 돌려 통과할 때만 씀
     */
    async deleteScope(ownerId: string, courseId: string, input: { kind: "CHAPTER" | "UNIT"; id: string }): Promise<{ removed: { chapters: number; units: number; questions: number; problemSets: number }; plan: PlanData }> {
      return exclusive(ownerId, async (tx) => {
        const course = await tx.course.findFirst({ where: { course_id: courseId, owner_id: ownerId } });
        if (!course) throw new NotFoundError(`과목(${courseId})을 찾을 수 없습니다`);
        const plan = await loadPlanDataWith(tx, ownerId);
        const courseChapters = new Set(plan.chapters.filter((ch) => ch.course_id === courseId).map((ch) => ch.chapter_id));
        const target = input.kind === "CHAPTER"
          ? plan.chapters.find((ch) => ch.chapter_id === input.id && courseChapters.has(ch.chapter_id))
          : plan.units.find((u) => u.unit_id === input.id && courseChapters.has(u.chapter_id));
        if (!target) throw new NotFoundError(`${input.kind === "CHAPTER" ? "대단원" : "중단원"}(${input.id})을 찾을 수 없습니다`);
        const activity = await courseActivityWith(tx, courseId);
        if (activity.sessions + activity.progress_records > 0) throw new ScopeNotDeletableError("COURSE_HAS_RECORDS", activity);
        if (activity.tasks > 0) throw new ScopeNotDeletableError("COURSE_HAS_BLOCKS", activity);

        const unitIds = new Set(input.kind === "CHAPTER" ? plan.units.filter((u) => u.chapter_id === input.id).map((u) => u.unit_id) : [input.id]);
        const units = plan.units.filter((u) => !unitIds.has(u.unit_id));
        const emptyChapters = new Set(
          plan.chapters.filter((ch) => courseChapters.has(ch.chapter_id) && (ch.chapter_id === input.id || !units.some((u) => u.chapter_id === ch.chapter_id))).map((ch) => ch.chapter_id),
        );
        const questions = plan.questions
          .map((q) => ({ ...q, unit_ids: q.unit_ids.filter((id) => !unitIds.has(id)) }))
          .filter((q) => q.unit_ids.length > 0);
        const goneQuestions = plan.questions.filter((q) => !questions.some((k) => k.question_id === q.question_id)).map((q) => q.question_id);
        const problemSets = plan.problemSets.filter((p) => p.course_id !== courseId || questions.some((q) => q.problem_set_id === p.problem_set_id));
        const goneSets = plan.problemSets.filter((p) => !problemSets.includes(p)).map((p) => p.problem_set_id);
        const issues = validatePlanData({ ...plan, chapters: plan.chapters.filter((ch) => !emptyChapters.has(ch.chapter_id)), units, questions, problemSets });
        if (issues.length > 0) throw new PlanValidationError(issues);

        // 단원을 지우면 문항-단원 링크·분량 근거는 연쇄 삭제됨. 링크가 0개가 될 문항은 먼저 지움
        if (goneSets.length) await tx.problemSet.deleteMany({ where: { problem_set_id: { in: goneSets } } });
        if (goneQuestions.length) await tx.questionItem.deleteMany({ where: { question_id: { in: goneQuestions } } });
        await tx.studyUnit.deleteMany({ where: { unit_id: { in: [...unitIds] } } });
        if (emptyChapters.size) await tx.chapter.deleteMany({ where: { chapter_id: { in: [...emptyChapters] } } });
        return {
          removed: { chapters: emptyChapters.size, units: unitIds.size, questions: goneQuestions.length, problemSets: goneSets.length },
          plan: await loadPlanDataWith(tx, ownerId),
        };
      });
    },

    // ── #228 기출 직접 입력 (기출 지정 저장, #91) ──

    /** 이 사용자의 기출로 지정한 문제 자료 (과목·이름·예상 시간) */
    async listExamSets(ownerId: string): Promise<ExamSetRecord[]> {
      const rows = await c.examSet.findMany({
        where: { problem_set: { course: { owner_id: ownerId } } },
        include: { problem_set: true },
        orderBy: [{ created_at: "asc" }, { problem_set_id: "asc" }],
      });
      return rows.map((r) => ({ problem_set_id: r.problem_set_id, course_id: r.problem_set.course_id, label: r.problem_set.label, estimated_minutes: r.estimated_minutes }));
    },

    /**
     * 직접 입력한 기출 하나를 저장: 문제 자료 1개 + 문항들(과목 전체 중단원에 연결) + 기출 지정(exam_set).
     * 계획(블록)·실행 기록이 있는 과목이면 409 — 이미 만든 최초 계획에는 기출 과업이 생기지 않으므로(구현 가정).
     * 소속(이 과목의 자료·이 과목의 단원)과 validatePlanData를 통과해야 씀.
     */
    async addExamSet(ownerId: string, courseId: string, input: { problemSet: ProblemSet; questions: QuestionItem[]; estimated_minutes: number }): Promise<ExamSetRecord> {
      const minutes = z.number().int().min(10).max(600).multipleOf(10).parse(input.estimated_minutes);
      return exclusive(ownerId, async (tx) => {
        const course = await tx.course.findFirst({ where: { course_id: courseId, owner_id: ownerId } });
        if (!course) throw new NotFoundError(`과목(${courseId})을 찾을 수 없습니다`);
        const activity = await courseActivityWith(tx, courseId);
        if (activity.sessions + activity.progress_records > 0) throw new ExamSetLockedError("COURSE_HAS_RECORDS", activity);
        if (activity.tasks > 0) throw new ExamSetLockedError("COURSE_HAS_BLOCKS", activity);
        const add = PlanAdditions.parse({ problemSets: [input.problemSet], questions: input.questions });
        const existing = await loadPlanDataWith(tx, ownerId);
        const chapterIds = new Set(existing.chapters.filter((ch) => ch.course_id === courseId).map((ch) => ch.chapter_id));
        const courseUnits = new Set(existing.units.filter((u) => chapterIds.has(u.chapter_id)).map((u) => u.unit_id));
        const issues: ValidationIssue[] = [];
        if (add.problemSets[0]!.course_id !== courseId) issues.push({ code: "CROSS_COURSE_REF", id: add.problemSets[0]!.problem_set_id, message: "이 과목의 기출이 아닙니다" });
        for (const q of add.questions) {
          if (q.problem_set_id !== add.problemSets[0]!.problem_set_id) issues.push({ code: "MISSING_REF", id: q.question_id, message: "문항이 이 기출에 속하지 않습니다" });
          for (const u of q.unit_ids) if (!courseUnits.has(u)) issues.push({ code: "CROSS_COURSE_REF", id: q.question_id, message: "문항이 이 과목의 단원이 아닌 단원을 가리킵니다" });
        }
        issues.push(...validatePlanData({ ...existing, problemSets: [...existing.problemSets, ...add.problemSets], questions: [...existing.questions, ...add.questions] }));
        if (issues.length > 0) throw new PlanValidationError(issues);
        await insertPlanRows(tx, add);
        await tx.examSet.create({ data: { problem_set_id: add.problemSets[0]!.problem_set_id, estimated_minutes: minutes } });
        return { problem_set_id: add.problemSets[0]!.problem_set_id, course_id: courseId, label: add.problemSets[0]!.label, estimated_minutes: minutes };
      });
    },

    /** 기출 지우기 (문제 자료·문항 함께). 계획·실행 기록이 있는 과목이면 409, 없거나 남의 것이면 404 */
    async deleteExamSet(ownerId: string, courseId: string, problemSetId: string): Promise<ExamSetRecord> {
      return exclusive(ownerId, async (tx) => {
        const row = await tx.examSet.findFirst({ where: { problem_set_id: problemSetId, problem_set: { course_id: courseId, course: { owner_id: ownerId } } }, include: { problem_set: true } });
        if (!row) throw new NotFoundError(`기출(${problemSetId})을 찾을 수 없습니다`);
        const activity = await courseActivityWith(tx, courseId);
        if (activity.sessions + activity.progress_records > 0) throw new ExamSetLockedError("COURSE_HAS_RECORDS", activity);
        if (activity.tasks > 0) throw new ExamSetLockedError("COURSE_HAS_BLOCKS", activity);
        await tx.problemSet.delete({ where: { problem_set_id: problemSetId } });
        return { problem_set_id: problemSetId, course_id: courseId, label: row.problem_set.label, estimated_minutes: row.estimated_minutes };
      });
    },

    // ── 3·4·7번 계획 데이터 ──
    loadPlanData: (ownerId: string) => inTx((tx) => loadPlanDataWith(tx, ownerId)),

    async courseHasTasks(ownerId: string, courseId: string): Promise<boolean> {
      return (await c.task.count({ where: { course_id: courseId, ...courseWhere(ownerId) } })) > 0;
    },

    /** 이 사용자의 과목 중 하나라도 블록(Task)이 있는지 — 시험 종료 시각(#146)처럼 모든 과목의 배정에 영향을 주는 변경용 */
    async hasAnyTasks(ownerId: string): Promise<boolean> {
      return (await c.task.count({ where: courseWhere(ownerId) })) > 0;
    },

    /**
     * 공통 스키마 데이터를 기존 계획에 더합니다.
     * zod 검증 → (기존 + 추가)에 대한 validatePlanData → 한 트랜잭션으로 저장.
     * 하나라도 실패하면 아무것도 저장하지 않습니다.
     */
    async savePlanAdditions(ownerId: string, additions: PlanAdditions): Promise<PlanData> {
      const add = PlanAdditions.parse(additions);
      return exclusive(ownerId, async (tx) => {
        const existing = await loadPlanDataWith(tx, ownerId);
        const merged: PlanData = {
          courses: existing.courses,
          chapters: [...existing.chapters, ...add.chapters],
          units: [...existing.units, ...add.units],
          problemSets: [...existing.problemSets, ...add.problemSets],
          questions: [...existing.questions, ...add.questions],
          tasks: [...existing.tasks, ...add.tasks],
        };
        const issues = validatePlanData(merged);
        const metaIds = new Set(add.taskMeta.map((m) => m.task_id));
        const newTaskIds = new Set(add.tasks.map((t) => t.task_id));
        for (const t of add.tasks) {
          if (!metaIds.has(t.task_id)) issues.push({ code: "MISSING_REF", id: t.task_id, message: "블록의 예상시간·수행 지침(TaskPlanMeta)이 없습니다" });
        }
        for (const m of add.taskMeta) {
          if (!newTaskIds.has(m.task_id)) issues.push({ code: "MISSING_REF", id: m.task_id, message: "TaskPlanMeta가 새 블록을 가리키지 않습니다" });
        }
        if (issues.length > 0) throw new PlanValidationError(issues);

        await insertPlanRows(tx, add);
        return loadPlanDataWith(tx, ownerId);
      });
    },

    /** 소유자의 단원별 분량 근거(#191). 주 수가 적혀 있던 단원만 */
    async listUnitWorkloads(ownerId: string): Promise<UnitWorkload[]> {
      const rows = await c.unitWorkload.findMany({ where: { unit: { chapter: { course: { owner_id: ownerId } } } }, orderBy: { unit_id: "asc" } });
      return rows.map((r) => UnitWorkload.parse({ unit_id: r.unit_id, weeks: r.weeks }));
    },

    /**
     * 에이전트 호출 예약 (#85): LLM을 부르기 **전에** 상한을 확인하고 "진행 중" 행(ok = null)을 남김.
     * 확인과 INSERT를 사용자별 advisory 잠금(AGENT_CALL_LOCK_NAMESPACE) 안 한 트랜잭션에서 해서
     * 동시 요청이 함께 통과하지 못함. 진행 중 행도 세므로, 함수가 강제 종료돼 결과를 못 쓴 호출도 상한에 남음.
     * 구현 가정: 데모 초기화(resetUserData)는 호출 기록을 지우지 않음 — 초기화로 호출 상한을 우회하지 못하게.
     */
    async reserveAgentCall(ownerId: string, input: AgentCallReservation): Promise<AgentCallReserveResult> {
      const r = AgentCallReservation.parse(input);
      const since = new Date(r.since);
      const windowMs = new Date(r.started_at).getTime() - since.getTime();
      return lockedTransaction(
        db,
        ownerId,
        async (tx) => {
          const where = { user_id: ownerId, counted: true, started_at: { gte: since } };
          const used = await tx.agentCall.count({ where });
          if (used >= r.limit) {
            // 창 안의 가장 오래된 호출이 창을 벗어나면 한 건 자리가 남
            const oldest = await tx.agentCall.findFirst({ where, orderBy: { started_at: "asc" }, select: { started_at: true } });
            return { reserved: false, retry_at: new Date((oldest?.started_at ?? new Date(r.started_at)).getTime() + windowMs).toISOString() };
          }
          const call_id = newId("call");
          await tx.agentCall.create({ data: { call_id, user_id: ownerId, step: r.step, started_at: new Date(r.started_at) } });
          return { reserved: true, call_id };
        },
        {},
        AGENT_CALL_LOCK_NAMESPACE,
      );
    },

    /** 예약한 호출의 결과 기록 (#85). 한 행 UPDATE라 잠금 없음 */
    async finishAgentCall(ownerId: string, callId: string, result: AgentCallResult): Promise<void> {
      const { usage, ...r } = AgentCallResult.parse(result);
      await c.agentCall.updateMany({ where: { call_id: callId, user_id: ownerId }, data: { ...r, ...(usage ?? {}) } });
    },

    /** 창 안에서 상한에 세는 가장 오래된 호출의 시작 시각 (대기 시간 계산, #234). 없으면 null */
    async oldestAgentCallAt(ownerId: string, since: Date): Promise<Date | null> {
      const row = await c.agentCall.findFirst({ where: { user_id: ownerId, counted: true, started_at: { gte: since } }, orderBy: { started_at: "asc" }, select: { started_at: true } });
      return row?.started_at ?? null;
    },

    /** since 이후 시작해 상한에 세는 에이전트 호출 수 (#85, 진행 중 포함). 잠금 없는 사전 확인용 */
    async countAgentCalls(ownerId: string, since: Date): Promise<number> {
      return c.agentCall.count({ where: { user_id: ownerId, counted: true, started_at: { gte: since } } });
    },

    async listTaskMeta(ownerId: string): Promise<TaskPlanMeta[]> {
      // 순서를 고정 (정렬 없이 두 번 읽으면 Postgres가 다른 순서로 돌려줄 수 있음)
      const rows = await c.taskPlanMeta.findMany({ where: { task: courseWhere(ownerId) }, orderBy: { task_id: "asc" } });
      return rows.map(toTaskPlanMeta);
    },

    /**
     * 메모만 수정. 잔여율·수행률 기록·배정·새 블록은 바뀌지 않음 (§10.2 "메모만 수정").
     * 실행 중 세션이 있어도 수정 가능. 한 행 UPDATE(행 잠금으로 충분)라 의도적으로 소유자 잠금 밖(#84) —
     * 메모 저장이 재계획 대기열 뒤에서 409를 받지 않게 함. 재계획은 resume_note를 쓰지 않음.
     */
    async updateResumeNote(ownerId: string, taskId: string, note: string | null): Promise<Task> {
      // 라우트 밖에서 불려도 상한(2,000자)을 지키도록 다시 검사
      ResumeNoteUpdate.shape.note.parse(note);
      return inTx(async (tx) => {
        await assertTaskOwned(tx, ownerId, taskId);
        const row = await tx.task.update({ where: { task_id: taskId }, data: { resume_note: note?.trim() || null }, include: taskInclude });
        return toTask(row);
      });
    },

    // ── 가용시간 (구현 가정: 수동 입력) ──
    async replaceAvailability(ownerId: string, windows: WindowInput[]): Promise<AvailabilityWindow[]> {
      const parsed = z.array(WindowInput).parse(windows);
      return exclusive(ownerId, async (tx) => {
        await tx.availabilityWindow.deleteMany({ where: { user_id: ownerId } });
        await tx.availabilityWindow.createMany({
          data: parsed.map((w) => ({ window_id: newId("win"), user_id: ownerId, start_at: new Date(w.start), end_at: new Date(w.end) })),
        });
        const rows = await tx.availabilityWindow.findMany({ where: { user_id: ownerId }, orderBy: { start_at: "asc" } });
        return rows.map(toAvailabilityWindow);
      });
    },

    async listAvailability(ownerId: string): Promise<AvailabilityWindow[]> {
      const rows = await c.availabilityWindow.findMany({ where: { user_id: ownerId }, orderBy: { start_at: "asc" } });
      return rows.map(toAvailabilityWindow);
    },

    // ── 핵심 충돌 선택 (#101, 구현 가정) ──
    async getCoreConflict(ownerId: string): Promise<CoreConflictRecord | null> {
      const row = await c.coreConflict.findUnique({ where: { owner_id: ownerId } });
      return row ? toCoreConflict(row) : null;
    },

    /**
     * 마지막 재계획의 핵심 충돌로 교체 (null이면 지움). 재계획(replanLocked)이 replaceSchedule과 같은 잠금 트랜잭션에서 부름.
     * 직전 충돌과 같은 두 과업(순서 무관)이면 conflict_id를 유지 — 화면이 들고 있는 ID로 고른 요청이 재계획 뒤에도 유효.
     */
    async replaceCoreConflict(
      ownerId: string,
      conflict: { task_ids: [string, string]; options: [ConflictPlan, ConflictPlan]; chosen_task_id: string | null; computed_at: string } | null,
    ): Promise<CoreConflictRecord | null> {
      return exclusive(ownerId, async (tx) => {
        const prev = await tx.coreConflict.findUnique({ where: { owner_id: ownerId } });
        if (!conflict) {
          if (prev) await tx.coreConflict.delete({ where: { owner_id: ownerId } });
          return null;
        }
        const parsed = CoreConflictRecord.omit({ conflict_id: true }).parse(conflict);
        const samePair = prev !== null && pairKey(prev.task_ids) === pairKey(parsed.task_ids);
        const data = {
          conflict_id: samePair ? prev.conflict_id : newId("conflict"),
          task_ids: parsed.task_ids,
          options: parsed.options,
          chosen_task_id: parsed.chosen_task_id,
          computed_at: new Date(parsed.computed_at),
        };
        const row = await tx.coreConflict.upsert({ where: { owner_id: ownerId }, create: { owner_id: ownerId, ...data }, update: data });
        return toCoreConflict(row);
      });
    },

    /** 그 두 과업 쌍(순서 무관)에 저장된 선택 */
    async getCoreConflictChoice(ownerId: string, taskIds: [string, string]): Promise<CoreConflictChoice | null> {
      const [a, b] = sortedPair(taskIds);
      const row = await c.coreConflictChoice.findUnique({ where: { owner_id_task_a_id_task_b_id: { owner_id: ownerId, task_a_id: a, task_b_id: b } } });
      return row ? toCoreConflictChoice(row) : null;
    },

    /** 선택 저장 (같은 쌍이면 덮어씀 — 마음을 바꿔 다른 안을 고를 수 있음). 남길 과업은 쌍 중 하나여야 함 */
    async saveCoreConflictChoice(ownerId: string, taskIds: [string, string], keptTaskId: string, at: string): Promise<CoreConflictChoice> {
      const [a, b] = sortedPair(taskIds);
      if (a === b || (keptTaskId !== a && keptTaskId !== b)) throw new ConflictError("남길 과업은 충돌한 두 과업 중 하나여야 합니다");
      const chosen_at = new Date(z.iso.datetime({ offset: true }).parse(at));
      return exclusive(ownerId, async (tx) => {
        const key = { owner_id: ownerId, task_a_id: a, task_b_id: b };
        const row = await tx.coreConflictChoice.upsert({
          where: { owner_id_task_a_id_task_b_id: key },
          create: { ...key, kept_task_id: keptTaskId, chosen_at },
          update: { kept_task_id: keptTaskId, chosen_at },
        });
        return toCoreConflictChoice(row);
      });
    },

    // ── 캘린더 바쁜 시간 (#93, 구현 가정: 가용시간과 따로 저장) ──
    /**
     * 연동한 캘린더에서 읽은 바쁜 구간으로 통째로 교체 (다시 읽은 결과가 최신 — 취소된 일정은 빠짐).
     * 사용자가 입력한 가용시간(availability_window)은 건드리지 않음. 겹치는 구간도 그대로 저장(빼기 계산이 처리).
     */
    async replaceCalendarBusy(ownerId: string, intervals: CalendarBusyInput[], opts: { now?: string } = {}): Promise<CalendarBusyInterval[]> {
      const parsed = z.array(CalendarBusyInput).parse(intervals);
      return exclusive(ownerId, async (tx) => {
        await tx.calendarBusyInterval.deleteMany({ where: { user_id: ownerId } });
        // 이벤트 키가 없는 구간을 지운 기록(busy:<busy_id>)은 busy_id가 새로 바뀌어 더는 맞지 않음 → 함께 정리
        // (직접 넣은 바쁜 시간을 통째로 바꾼 뒤에도 지운 시간이 가용시간으로 남지 않게, #212 리뷰)
        await tx.fixedEventExclusion.deleteMany({ where: { user_id: ownerId, kind: "CALENDAR", ref_key: { startsWith: "busy:" } } });
        await pruneExclusions(tx, ownerId, opts.now);
        await tx.calendarBusyInterval.createMany({
          data: parsed.map((w) => ({
            busy_id: newId("busy"),
            user_id: ownerId,
            start_at: new Date(w.start),
            end_at: new Date(w.end),
            title: w.title ?? null,
            event_key: w.event_key ?? null,
          })),
        });
        const rows = await tx.calendarBusyInterval.findMany({ where: { user_id: ownerId }, orderBy: [{ start_at: "asc" }, { end_at: "asc" }] });
        return rows.map(toCalendarBusyInterval);
      });
    },

    async listCalendarBusy(ownerId: string): Promise<CalendarBusyInterval[]> {
      const rows = await c.calendarBusyInterval.findMany({ where: { user_id: ownerId }, orderBy: [{ start_at: "asc" }, { end_at: "asc" }] });
      return rows.map(toCalendarBusyInterval);
    },

    // ── 수업 시간표 (#209, 구현 가정: 공부 가능 시간과 따로 저장하는 고정 일정) ──
    /**
     * 시간표를 다시 불러온 결과로 수업 시간을 통째로 교체하고 출처를 기록. source가 null이면 시간표 연결 해제(수업 모두 지움).
     * 학생이 칠한 공부 가능 시간·캘린더 일정·날짜별 불가 구간은 건드리지 않음.
     */
    async replaceClassSlots(
      ownerId: string,
      slots: ClassSlotInput[],
      source: { provider: "EVERYTIME"; url: string; label: string | null; imported_at: string } | null,
    ): Promise<{ slots: ClassSlot[]; source: TimetableSource | null }> {
      const parsed = z.array(ClassSlotInput).parse(slots);
      return exclusive(ownerId, async (tx) => {
        // 날짜별로 지운 수업(#212)은 다시 불러와도 유지: 수업 ID는 새로 생기므로 같은 수업(과목명·요일·시각)의 새 ID로 옮김.
        // 시간표에서 빠진 수업의 기록만 사라짐 (휴강·종강으로 지운 수업이 다시 불러오기로 되살아나지 않게, #212 리뷰)
        const signature = (x: { name: string; weekday: number; start_minute: number; end_minute: number }) => `${x.name}|${x.weekday}|${x.start_minute}|${x.end_minute}`;
        const oldSlots = new Map((await tx.classSlot.findMany({ where: { user_id: ownerId } })).map((o) => [o.slot_id, signature(o)]));
        const oldExclusions = await tx.fixedEventExclusion.findMany({ where: { user_id: ownerId, kind: "CLASS" } });
        await tx.classSlot.deleteMany({ where: { user_id: ownerId } });
        await tx.fixedEventExclusion.deleteMany({ where: { user_id: ownerId, kind: "CLASS" } });
        const created = parsed.map((s) => ({ slot_id: newId("class"), user_id: ownerId, ...s }));
        await tx.classSlot.createMany({ data: created });
        const newIdOf = new Map(created.map((n) => [signature(n), n.slot_id]));
        const carried = oldExclusions.flatMap((x) => {
          const [oldId, date] = x.ref_key.split("|");
          const newSlot = newIdOf.get(oldSlots.get(oldId!) ?? "");
          return newSlot && date ? [{ ...x, exclusion_id: newId("excl"), ref_key: `${newSlot}|${date}` }] : [];
        });
        if (carried.length) await tx.fixedEventExclusion.createMany({ data: carried, skipDuplicates: true });
        let saved: TimetableSource | null = null;
        if (source) {
          const data = { provider: source.provider, url: source.url, label: source.label, imported_at: new Date(source.imported_at) };
          saved = toTimetableSource(await tx.timetableSource.upsert({ where: { user_id: ownerId }, create: { user_id: ownerId, ...data }, update: data }));
        } else {
          await tx.timetableSource.deleteMany({ where: { user_id: ownerId } });
        }
        const rows = await tx.classSlot.findMany({ where: { user_id: ownerId }, orderBy: [{ weekday: "asc" }, { start_minute: "asc" }, { slot_id: "asc" }] });
        return { slots: rows.map(toClassSlot), source: saved };
      });
    },

    async listClassSlots(ownerId: string): Promise<ClassSlot[]> {
      const rows = await c.classSlot.findMany({ where: { user_id: ownerId }, orderBy: [{ weekday: "asc" }, { start_minute: "asc" }, { slot_id: "asc" }] });
      return rows.map(toClassSlot);
    },

    async getTimetableSource(ownerId: string): Promise<TimetableSource | null> {
      const row = await c.timetableSource.findUnique({ where: { user_id: ownerId } });
      return row ? toTimetableSource(row) : null;
    },

    // ── Google 캘린더 연결 (#210) ──
    async getGoogleCalendarConnection(ownerId: string): Promise<GoogleCalendarConnection | null> {
      const row = await c.googleCalendarConnection.findUnique({ where: { user_id: ownerId } });
      return row ? toGoogleCalendarConnection(row) : null;
    },

    /** 연결(OAuth 콜백) 저장 — 다시 연결하면 토큰을 교체. 새 refresh_token이 없으면(재동의 없이 재연결) 기존 것을 유지 */
    async saveGoogleCalendarConnection(
      ownerId: string,
      input: { email: string | null; refresh_token: string | null; access_token: string; access_expires_at: string; connected_at: string },
    ): Promise<GoogleCalendarConnection> {
      const existing = await c.googleCalendarConnection.findUnique({ where: { user_id: ownerId } });
      const refresh = input.refresh_token ?? existing?.refresh_token;
      if (!refresh) throw new ConflictError("Google에서 갱신 토큰을 받지 못했습니다. 연결을 해제한 뒤 다시 연결하세요");
      const data = {
        email: input.email ?? existing?.email ?? null,
        refresh_token: refresh,
        access_token: input.access_token,
        access_expires_at: new Date(input.access_expires_at),
        connected_at: new Date(input.connected_at),
      };
      const row = await c.googleCalendarConnection.upsert({ where: { user_id: ownerId }, create: { user_id: ownerId, ...data }, update: data });
      return toGoogleCalendarConnection(row);
    },

    /** 토큰 갱신·동기화 시각 기록 (보낸 필드만) */
    async updateGoogleCalendarConnection(
      ownerId: string,
      patch: { access_token?: string; access_expires_at?: string; last_synced_at?: string; refresh_token?: string },
      /** 이때 만든 연결일 때만 (그사이 다른 계정으로 다시 연결했으면 옛 토큰으로 덮지 않음, #241) */
      connectedAt?: string,
    ): Promise<void> {
      await c.googleCalendarConnection.updateMany({
        where: { user_id: ownerId, ...(connectedAt ? { connected_at: new Date(connectedAt) } : {}) },
        data: {
          // 갱신 때 Google이 새 refresh_token을 주면(rotation) 바꿔 저장
          ...(patch.refresh_token !== undefined ? { refresh_token: patch.refresh_token } : {}),
          ...(patch.access_token !== undefined ? { access_token: patch.access_token } : {}),
          ...(patch.access_expires_at !== undefined ? { access_expires_at: new Date(patch.access_expires_at) } : {}),
          ...(patch.last_synced_at !== undefined ? { last_synced_at: new Date(patch.last_synced_at) } : {}),
        },
      });
    },

    /** 연결 해제 — 지운 캘린더 일정 기록(#212)도 함께 지움 (다른 계정을 다시 연결할 수 있으므로) */
    async deleteGoogleCalendarConnection(ownerId: string): Promise<void> {
      await exclusive(ownerId, async (tx) => {
        await tx.googleCalendarConnection.deleteMany({ where: { user_id: ownerId } });
        await tx.fixedEventExclusion.deleteMany({ where: { user_id: ownerId, kind: "CALENDAR" } });
      });
    },

    // ── 고정 일정 지우기 (#212) ──
    async listFixedExclusions(ownerId: string): Promise<FixedEventExclusion[]> {
      const rows = await c.fixedEventExclusion.findMany({ where: { user_id: ownerId }, orderBy: [{ start_at: "asc" }, { exclusion_id: "asc" }] });
      return rows.map(toFixedEventExclusion);
    },

    /**
     * 고른 고정 일정을 한 번에 지움 (지우기 → 선택 → 확정). 한 잠금 트랜잭션:
     *  - 수업: 그날 한 번만 제외 기록 (다른 날짜 같은 수업은 그대로). 남의·없는 수업이면 NotFoundError
     *  - 캘린더(busy_id 또는 이벤트 키): 바쁜 구간 행을 지우고 이벤트 키+시작 시각으로 제외 기록 → 같은 일정은 다시 동기화해도
     *    되살아나지 않음(시간을 옮기면 새 일정으로 봄). 남의·없는 구간이면 NotFoundError
     * 이미 지운 것을 다시 보내면 무시(중복 기록 없음). 돌려주는 값은 새로 지운 수.
     */
    async removeFixedEvents(
      ownerId: string,
      input: { classes: { slot_id: string; date: string; start: string; end: string }[]; calendarKeys: string[] },
      opts: { now?: string } = {},
    ): Promise<{ removed: number }> {
      return exclusive(ownerId, async (tx) => {
        await pruneExclusions(tx, ownerId, opts.now);
        let removed = 0;
        const slotIds = [...new Set(input.classes.map((x) => x.slot_id))];
        const slots = await tx.classSlot.findMany({ where: { user_id: ownerId, slot_id: { in: slotIds } } });
        const byId = new Map(slots.map((s) => [s.slot_id, s]));
        for (const x of input.classes) {
          const slot = byId.get(x.slot_id);
          if (!slot) throw new NotFoundError(`수업(${x.slot_id})을 찾을 수 없습니다`);
          const res = await tx.fixedEventExclusion.createMany({
            data: [{ exclusion_id: newId("excl"), user_id: ownerId, kind: "CLASS", ref_key: `${x.slot_id}|${x.date}`, title: slot.name, start_at: new Date(x.start), end_at: new Date(x.end) }],
            skipDuplicates: true,
          });
          removed += res.count;
        }
        // 캘린더 일정은 busy_id 또는 이벤트 키로 고름 (이벤트 키는 다시 동기화해도 같아 열린 화면에서도 지울 수 있음)
        const keys = [...new Set(input.calendarKeys)];
        const rows = keys.length
          ? await tx.calendarBusyInterval.findMany({ where: { user_id: ownerId, OR: [{ busy_id: { in: keys } }, { event_key: { in: keys } }] } })
          : [];
        const missing = keys.find((k) => !rows.some((r) => r.busy_id === k || r.event_key === k));
        if (missing) throw new NotFoundError(`캘린더 일정(${missing})을 찾을 수 없습니다`);
        for (const row of rows) {
          // 기록 키 = 이벤트 키 + 시작 시각: Google에서 시간을 옮긴 일정은 다음 동기화 때 다시 막음
          const refKey = `${row.event_key ?? `busy:${row.busy_id}`}@${row.start_at.toISOString()}`;
          await tx.fixedEventExclusion.createMany({
            data: [{ exclusion_id: newId("excl"), user_id: ownerId, kind: "CALENDAR", ref_key: refKey, title: row.title ?? "캘린더 일정", start_at: row.start_at, end_at: row.end_at }],
            skipDuplicates: true,
          });
          await tx.calendarBusyInterval.delete({ where: { busy_id: row.busy_id } });
          removed += 1;
        }
        return { removed };
      });
    },

    // ── 날짜별 수동 불가 구간 (#145) — 한 건씩 추가·수정·삭제. 다른 날짜의 예외·주간 패턴·캘린더 일정은 그대로 ──

    async listManualUnavailable(ownerId: string): Promise<ManualUnavailable[]> {
      const rows = await c.manualUnavailable.findMany({ where: { user_id: ownerId }, orderBy: [{ start_at: "asc" }, { end_at: "asc" }, { unavailable_id: "asc" }] });
      return rows.map(toManualUnavailable);
    },

    async createManualUnavailable(ownerId: string, window: WindowInput): Promise<ManualUnavailable> {
      const w = WindowInput.parse(window);
      return exclusive(ownerId, async (tx) => {
        const row = await tx.manualUnavailable.create({
          data: { unavailable_id: newId("unav"), user_id: ownerId, start_at: new Date(w.start), end_at: new Date(w.end) },
        });
        return toManualUnavailable(row);
      });
    },

    /** 다른 사용자의 구간이나 없는 구간이면 NotFoundError(404) */
    async updateManualUnavailable(ownerId: string, unavailableId: string, window: WindowInput): Promise<ManualUnavailable> {
      const w = WindowInput.parse(window);
      return exclusive(ownerId, async (tx) => {
        const { count } = await tx.manualUnavailable.updateMany({
          where: { unavailable_id: unavailableId, user_id: ownerId },
          data: { start_at: new Date(w.start), end_at: new Date(w.end) },
        });
        if (count === 0) throw new NotFoundError(`불가 구간(${unavailableId})을 찾을 수 없습니다`);
        return toManualUnavailable(await tx.manualUnavailable.findUniqueOrThrow({ where: { unavailable_id: unavailableId } }));
      });
    },

    /** 다른 사용자의 구간이나 없는 구간이면 NotFoundError(404) */
    async deleteManualUnavailable(ownerId: string, unavailableId: string): Promise<ManualUnavailable> {
      return exclusive(ownerId, async (tx) => {
        const row = await tx.manualUnavailable.findFirst({ where: { unavailable_id: unavailableId, user_id: ownerId } });
        if (!row) throw new NotFoundError(`불가 구간(${unavailableId})을 찾을 수 없습니다`);
        await tx.manualUnavailable.delete({ where: { unavailable_id: unavailableId } });
        return toManualUnavailable(row);
      });
    },

    /** 요일별 패턴 교체 (#92, 설계 정리 D1). 펼치지 않고 그대로 저장 — 재계획 때 스케줄러가 시험일까지 펼침 */
    async replaceWeeklyAvailability(ownerId: string, slots: WeeklyAvailabilitySlot[]): Promise<WeeklyAvailabilitySlot[]> {
      const parsed = z.array(WeeklyAvailabilitySlot).parse(slots);
      return exclusive(ownerId, async (tx) => {
        await tx.weeklyAvailabilitySlot.deleteMany({ where: { user_id: ownerId } });
        await tx.weeklyAvailabilitySlot.createMany({
          data: parsed.map((w) => ({ slot_id: newId("wslot"), user_id: ownerId, ...w })),
        });
        return listWeekly(tx, ownerId);
      });
    },

    async listWeeklyAvailability(ownerId: string): Promise<WeeklyAvailabilitySlot[]> {
      return listWeekly(c, ownerId);
    },

    // ── 배정·보류 후보 (구현 가정) ──
    async listScheduleBlocks(ownerId: string): Promise<ScheduleBlockRecord[]> {
      const rows = await c.scheduleBlock.findMany({ where: { user_id: ownerId }, orderBy: { start_at: "asc" } });
      return rows.map(toScheduleBlock);
    },

    /**
     * 재계획 때 지우지 않고 남겨둘 "앞으로의" 배정: 실행 중(RUNNING·PAUSED) 세션이 붙은 배정.
     * 구현 가정: 실행 중 과업 보호 (§11 재계획 트리거 세부)
     */
    async listLockedBlocks(ownerId: string, now: string): Promise<ScheduleBlockRecord[]> {
      const rows = await c.scheduleBlock.findMany({
        where: { user_id: ownerId, end_at: { gt: new Date(now) }, sessions: { some: { status: { not: "ENDED" } } } },
        orderBy: { start_at: "asc" },
      });
      return rows.map(toScheduleBlock);
    },

    /**
     * 실행 중(RUNNING·PAUSED) 세션 (#70). 배정과 무관 — 배정 시간을 넘겨 계속하거나, 지난 배정·배정 없이 시작한 세션도 포함.
     * `last_event_at`은 마지막 타이머 이벤트(START·PAUSE·RESUME) 시각 — 재계획이 오래 방치된 세션을 가려내는 데 씀.
     * 보호·방치 판정은 재계획(apps/web planning.ts)이 함.
     */
    async listActiveSessions(ownerId: string): Promise<{ task_id: string; status: "RUNNING" | "PAUSED"; last_event_at: string }[]> {
      const rows = await c.executionSession.findMany({
        where: { task: courseWhere(ownerId), status: { not: "ENDED" } },
        orderBy: { task_id: "asc" },
        select: { task_id: true, status: true, started_at: true, events: { orderBy: { at: "desc" }, take: 1, select: { at: true } } },
      });
      return rows.map((r) => ({
        task_id: r.task_id,
        status: r.status === "PAUSED" ? "PAUSED" : "RUNNING",
        last_event_at: iso(r.events[0]?.at ?? r.started_at),
      }));
    },

    /** 같은 과목 연속 학습 상한 계산용 이력. [from, until)에 겹치는 실측 구간과 타이머가 없는 지난 배정의 추정 구간. */
    async listStudyHistory(ownerId: string, from: Date, until: Date, opts: { staleAfterMs?: number } = {}) {
      const [sessions, estimates] = await Promise.all([
        c.executionSession.findMany({
          where: { task: courseWhere(ownerId), started_at: { lt: until }, OR: [{ ended_at: null }, { ended_at: { gt: from } }] },
          select: { task: { select: { course_id: true } }, events: { orderBy: { at: "asc" }, select: { at: true, type: true } } },
        }),
        c.scheduleBlock.findMany({
          where: {
            user_id: ownerId, start_at: { lt: until }, end_at: { gt: from, lte: until },
            sessions: { none: {} },
            // 미응답은 배정 길이 추정치를 유지하고, 세션 없이 모두 0%로 확인된 배정은 제외한다.
            OR: [{ progress: { none: {} } }, { progress: { some: { progress_percent: { gt: 0 } } } }],
          },
          select: { task: { select: { course_id: true } }, start_at: true, end_at: true },
        }),
      ]);
      const measured = sessions.flatMap((s) => {
        const events = s.events.map((e) => ({ type: e.type, at: iso(e.at) }));
        // 이벤트 없이 staleAfterMs보다 길게 이어진 구간은 방치로 보고 뺌 (#235) — 아직 끝내지 않은 세션도, 다음 날 돌아와 종료를 눌러
        // START~END가 10시간이 된 세션도 같은 규칙
        return activeStudyIntervals(events, iso(until)).filter((b) => b.end - b.start <= (opts.staleAfterMs ?? Infinity)).map((b) => ({ course_id: s.task.course_id, measured: true, ...b }));
      });
      return [
        ...measured,
        ...estimates.map((b) => ({ course_id: b.task.course_id, measured: false, start: b.start_at.getTime(), end: b.end_at.getTime() })),
      ].filter((b) => b.end > from.getTime() && b.start < until.getTime() && b.start < b.end);
    },

    /**
     * 재계획 결과 반영.
     * 구현 가정: 이미 끝난 배정(end ≤ now)은 기록으로 남기고, 앞으로의 배정 중 실행 중 세션이 없는 것만 새로 바꿉니다.
     * 진행 시간 중에 세션을 일찍 끝낸 배정은 지우지 않고 종료 시각을 now로 줄여 남깁니다.
     * 시작 시각 전에 미리 실행을 끝낸 배정은 실제 실행 구간으로 옮겨 남깁니다 (#69).
     * 실행 기록(세션·수행률)은 배정이 지워져도 task_id로 남습니다.
     */
    /**
     * 재계획 이력 한 행 기록 (#238, 사용자 테스트 분석용). 재계획(replanLocked)이 replaceSchedule·replaceCoreConflict와 같은
     * 잠금 트랜잭션에서 부름 — 재계획이 실패하면 함께 롤백. 과업이 이 사용자 것인지 확인(다른 사용자 과업 ID를 남기지 않음).
     */
    async recordReplanEvent(ownerId: string, input: { at: string; trigger: ReplanTrigger; summary: ReplanSummary }): Promise<ReplanEventRecord> {
      const at = new Date(z.iso.datetime({ offset: true }).parse(input.at));
      const trigger = ReplanTrigger.parse(input.trigger);
      const parsed = ReplanSummary.parse(input.summary);
      // 시각은 UTC ISO로 맞춰 저장 (분석 때 행끼리 문자열로 비교할 수 있게)
      const utc = (t: string) => new Date(t).toISOString();
      const summary = { ...parsed, blocks: parsed.blocks.map((b) => ({ task_id: b.task_id, start: utc(b.start), end: utc(b.end) })) };
      return exclusive(ownerId, async (tx) => {
        const taskIds = new Set([...summary.blocks, ...summary.holds].map((b) => b.task_id));
        for (const id of summary.core_conflict?.task_ids ?? []) taskIds.add(id);
        const owned = await tx.task.count({ where: { task_id: { in: [...taskIds] }, ...courseWhere(ownerId) } });
        if (owned !== taskIds.size) throw new NotFoundError("다른 사용자의 블록이나 없는 블록이 포함돼 있습니다");
        const row = await tx.replanEvent.create({ data: { event_id: newId("replan"), user_id: ownerId, at, trigger, summary } });
        return toReplanEvent(row);
      });
    },

    /** 이 사용자의 재계획 이력 (기록 순). 운영 내보내기·테스트용 — API로 열지 않음 */
    async listReplanEvents(ownerId: string): Promise<ReplanEventRecord[]> {
      const rows = await c.replanEvent.findMany({ where: { user_id: ownerId }, orderBy: { seq: "asc" } });
      return rows.map(toReplanEvent);
    },

    async replaceSchedule(ownerId: string, input: ReplaceScheduleInput): Promise<{ blocks: ScheduleBlockRecord[]; holds: HoldCandidate[] }> {
      const now = new Date(z.iso.datetime({ offset: true }).parse(input.now));
      const blocks = z.array(BlockInput).parse(input.blocks);
      const holds = z.array(HoldInput).parse(input.holds);
      return exclusive(ownerId, async (tx) => {
        const taskIds = new Set([...blocks, ...holds].map((b) => b.task_id));
        const owned = await tx.task.count({ where: { task_id: { in: [...taskIds] }, ...courseWhere(ownerId) } });
        if (owned !== taskIds.size) throw new NotFoundError("다른 사용자의 블록이나 없는 블록이 포함돼 있습니다");

        // 이미 시작했고 실행(세션)까지 끝난 배정은 지우지 않고 지금까지로 줄여 기록으로 남김
        await tx.scheduleBlock.updateMany({
          where: {
            user_id: ownerId,
            start_at: { lt: now },
            end_at: { gt: now },
            sessions: { some: {}, none: { status: { not: "ENDED" } } },
          },
          data: { end_at: now },
        });
        // 시작 시각 전에 미리 실행(세션)까지 끝낸 배정도 지우지 않고 실제 실행 구간(첫 세션 시작 ~ 마지막 세션 종료)으로
        // 옮겨 기록으로 남김 (#69) — 화면이 들고 있는 배정 ID가 그대로 남아 같은 화면에서 이어서 시작할 수 있고,
        // 세션·수행률 기록의 배정 연결도 끊기지 않음. 실행 구간은 now 이전이라 앞으로의 가용시간을 차지하지 않음.
        const ranEarly = await tx.scheduleBlock.findMany({
          where: { user_id: ownerId, start_at: { gte: now }, sessions: { some: {}, none: { status: { not: "ENDED" } } } },
          select: { block_id: true, sessions: { select: { started_at: true, ended_at: true } } },
        });
        for (const b of ranEarly) {
          const start = Math.min(...b.sessions.map((x) => x.started_at.getTime()));
          const end = Math.min(now.getTime(), Math.max(...b.sessions.map((x) => (x.ended_at ?? now).getTime())));
          // 구현 가정: 실행 구간이 0분이면(시작 즉시 종료) 남길 구간이 없어 지금처럼 지움 (세션 연결은 SET NULL)
          if (start < end) await tx.scheduleBlock.update({ where: { block_id: b.block_id }, data: { start_at: new Date(start), end_at: new Date(end) } });
        }
        await tx.scheduleBlock.deleteMany({
          where: { user_id: ownerId, end_at: { gt: now }, sessions: { none: { status: { not: "ENDED" } } } },
        });
        await tx.scheduleBlock.createMany({
          data: blocks.map((b) => ({
            block_id: newId("blk"),
            user_id: ownerId,
            task_id: b.task_id,
            start_at: new Date(b.start),
            end_at: new Date(b.end),
            split_index: b.split_index,
          })),
        });
        await tx.holdCandidate.deleteMany({ where: { task: courseWhere(ownerId) } });
        await tx.holdCandidate.createMany({ data: holds.map((h) => ({ task_id: h.task_id, reason: h.reason, computed_at: now })) });

        const [b, h] = await Promise.all([
          tx.scheduleBlock.findMany({ where: { user_id: ownerId }, orderBy: { start_at: "asc" } }),
          tx.holdCandidate.findMany({ where: { task: courseWhere(ownerId) } }),
        ]);
        return { blocks: b.map(toScheduleBlock), holds: h.map(toHoldCandidate) };
      });
    },

    async listHoldCandidates(ownerId: string): Promise<HoldCandidate[]> {
      const rows = await c.holdCandidate.findMany({ where: { task: courseWhere(ownerId) } });
      return rows.map(toHoldCandidate);
    },

    // ── 실행 세션·타이머 (F06, 구현 가정 테이블) ──
    async getActiveSession(ownerId: string, taskId: string): Promise<ExecutionSession | null> {
      const row = await c.executionSession.findFirst({
        where: { task_id: taskId, status: { not: "ENDED" }, task: courseWhere(ownerId) },
        include: { events: true },
      });
      return row ? toExecutionSession(row) : null;
    },

    async getSession(ownerId: string, sessionId: string): Promise<ExecutionSession> {
      const row = await c.executionSession.findFirst({ where: { session_id: sessionId, task: courseWhere(ownerId) }, include: { events: true } });
      if (!row) throw new NotFoundError(`세션(${sessionId})을 찾을 수 없습니다`);
      return toExecutionSession(row);
    },

    /**
     * 타이머 시작. 확인~생성 사이에 같은 요청이 끼어들지 않게 소유자 잠금 안에서 처리(#73).
     * 안전장치: DB 부분 유일 인덱스 execution_session_one_active (Task당 ENDED가 아닌 세션 하나)
     */
    async startSession(ownerId: string, input: { task_id: string; block_id?: string | null; at: string }): Promise<ExecutionSession> {
      const at = new Date(z.iso.datetime({ offset: true }).parse(input.at));
      try {
        return await exclusive(ownerId, async (tx) => {
          const task = await assertTaskOwned(tx, ownerId, input.task_id);
          if (toNumber(task.remaining_percent) === 0) throw new ConflictError("이미 완료된 블록입니다 (잔여율 0)");
          const active = await tx.executionSession.count({ where: { task_id: input.task_id, status: { not: "ENDED" } } });
          if (active > 0) throw new ConflictError(ACTIVE_SESSION_EXISTS);
          if (input.block_id) {
            const block = await tx.scheduleBlock.findFirst({ where: { block_id: input.block_id, task_id: input.task_id, user_id: ownerId } });
            if (!block) throw new NotFoundError(`배정(${input.block_id})을 찾을 수 없습니다`);
          }
          const row = await tx.executionSession.create({
            data: {
              session_id: newId("ses"),
              task_id: input.task_id,
              block_id: input.block_id ?? null,
              status: "RUNNING",
              started_at: at,
              events: { create: { event_id: newId("evt"), type: "START", at } },
            },
            include: { events: true },
          });
          return toExecutionSession(row);
        });
      } catch (e) {
        // 잠금을 거치지 않은 경로와 겹쳐 부분 유일 인덱스에 걸린 경우
        if (isUniqueViolation(e)) throw new ConflictError(ACTIVE_SESSION_EXISTS);
        throw e;
      }
    },

    /** PAUSE · RESUME · END. END이면 정지 시간을 뺀 실제 학습시간을 확정합니다. */
    async applyTimerEvent(ownerId: string, sessionId: string, type: Exclude<TimerEventType, "START">, atInput: string): Promise<ExecutionSession> {
      const at = new Date(z.iso.datetime({ offset: true }).parse(atInput));
      // 읽은 상태로 전이를 판단하므로 소유자 잠금 안에서 처리 — END와 PAUSE가 동시에 와도 ENDED가 되돌아가지 않음(#73)
      return exclusive(ownerId, async (tx) => {
        const row = await tx.executionSession.findFirst({ where: { session_id: sessionId, task: courseWhere(ownerId) }, include: { events: true } });
        if (!row) throw new NotFoundError(`세션(${sessionId})을 찾을 수 없습니다`);
        const status = nextStatus(row.status, type);
        const current = toExecutionSession(row);
        const events = [...current.events, { type, at: at.toISOString() }];
        const activeSeconds = computeActiveSeconds(events); // 시간 역행이면 여기서 에러
        const updated = await tx.executionSession.update({
          where: { session_id: sessionId },
          data: {
            status,
            ended_at: status === "ENDED" ? at : null,
            active_seconds: activeSeconds,
            events: { create: { event_id: newId("evt"), type, at } },
          },
          include: { events: true },
        });
        return toExecutionSession(updated);
      });
    },

    /** task_id → 종료된 세션의 실제 학습시간 합(초) */
    async sessionTotals(ownerId: string): Promise<Record<string, number>> {
      const rows = await c.executionSession.groupBy({
        by: ["task_id"],
        where: { status: "ENDED", task: courseWhere(ownerId) },
        _sum: { active_seconds: true },
      });
      return Object.fromEntries(rows.map((r) => [r.task_id, r._sum.active_seconds ?? 0]));
    },

    // ── 수행률·메모 (F07) ──
    /**
     * 현재 잔여분 기준 수행률을 블록에 적용합니다 (recordProgress = applyProgress + 메모 유지).
     * 같은 request_id는 한 번만 적용하고, 다시 오면 처음 결과를 돌려줍니다 (§8.7).
     * 갱신 전 잔여율이 그사이 바뀌었으면(동시 제출) ConflictError.
     */
    async submitProgress(ownerId: string, submission: ProgressSubmission): Promise<ProgressResult> {
      const s = ProgressSubmission.parse(submission);

      try {
        // 소유자 잠금 안에서 처리 — 같은 요청이 동시에 오면 두 번째는 잠금에서 기다렸다가 먼저 커밋된 기록을 보고 duplicate
        return await exclusive(ownerId, async (tx) => {
          // 재전송 판정은 이 사용자의 기록에서만 (#87) — 다른 사용자의 기록 내용·블록을 비교해 존재를 드러내지 않음
          const prev = await tx.progressRecord.findFirst({ where: { request_id: s.request_id, task: courseWhere(ownerId) } });
          if (prev) {
            if (prev.task_id !== s.task_id) throw new ConflictError("같은 요청 ID가 다른 블록에 이미 쓰였습니다");
            // 재전송이 아니라 내용을 바꾼 새 응답이면 조용히 무시하지 않고 알림.
            // block_id는 둘 다 값이 있을 때만 비교 — 생략한 재전송(세션의 배정을 복사한 기록)과, 그사이 재계획으로 앞으로의
            // 배정이 지워져 연결이 끊긴(SET NULL) 기록의 재전송은 같은 응답으로 봄
            const blockChanged = s.block_id !== null && prev.block_id !== null && prev.block_id !== s.block_id;
            if (prev.progress_percent !== s.progress_percent || prev.session_id !== s.session_id || prev.note !== (s.note?.trim() || null) || blockChanged) {
              throw new ConflictError("같은 요청 ID로 다른 내용이 왔습니다. 새로고침 후 다시 입력하세요");
            }
            const task = await tx.task.findFirst({ where: { task_id: s.task_id, ...courseWhere(ownerId) }, include: taskInclude });
            if (!task) throw new NotFoundError(`블록(${s.task_id})을 찾을 수 없습니다`);
            return { task: toTask(task), record: toProgressRecord(prev), duplicate: true };
          }

          const row = await assertTaskOwned(tx, ownerId, s.task_id);
          const before = toTask(row);
          if (before.remaining_percent === 0) throw new ConflictError("이미 완료된 블록입니다 (잔여율 0)");
          // request_id는 전역 유일 — 다른 사용자가 이미 쓴 ID면 내용은 드러내지 않고 새 ID로 보내라고만 알림 (#87).
          // 트랜잭션 안에서는 유일 제약 위반(P2002) 뒤 이어 갈 수 없으므로 삽입 전에 확인
          const taken = await tx.progressRecord.findUnique({ where: { request_id: s.request_id }, select: { record_id: true } });
          if (taken) throw new RequestIdReusedError();

          let sessionBlockId: string | null = null;
          if (s.session_id) {
            const session = await tx.executionSession.findFirst({ where: { session_id: s.session_id, task_id: s.task_id } });
            if (!session) throw new NotFoundError(`세션(${s.session_id})을 찾을 수 없습니다`);
            if (session.status !== "ENDED") throw new ConflictError("타이머를 종료한 뒤 수행률을 입력하세요");
            // 트랜잭션 안에서는 유일 제약 위반(P2002) 뒤 다시 조회할 수 없으므로(트랜잭션 abort) 삽입 전에 확인
            const recorded = await tx.progressRecord.findUnique({ where: { session_id: s.session_id } });
            if (recorded) throw new ConflictError(SESSION_PROGRESS_EXISTS);
            sessionBlockId = session.block_id;
          }
          if (s.block_id) {
            // 이 사용자·이 블록(Task)의 배정이어야 함 (다른 사용자·다른 Task면 존재를 드러내지 않고 404)
            const block = await tx.scheduleBlock.findFirst({ where: { block_id: s.block_id, task_id: s.task_id, user_id: ownerId } });
            if (!block) throw new NotFoundError(`배정(${s.block_id})을 찾을 수 없습니다`);
            if (sessionBlockId !== null && sessionBlockId !== s.block_id) {
              throw new ConflictError("세션의 배정과 다른 배정(block_id)이 왔습니다. 새로고침 후 다시 입력하세요");
            }
          }

          const res = await applyProgressTx(tx, before, {
            request_id: s.request_id,
            session_id: s.session_id,
            // 구현 가정(#88): 보낸 배정 → 세션의 배정 → 없음. 둘 다 없으면 어느 배정인지 추측하지 않음
            block_id: s.block_id ?? sessionBlockId ?? null,
            review_request_id: null,
            progress_percent: s.progress_percent,
            note: s.note,
          });
          return { ...res, duplicate: false };
        });
      } catch (e) {
        // 정상 경로에서는 잠금 안 확인이 먼저 걸러 냄. 남는 경우(다른 사용자가 같은 request_id를 동시에 쓰는 등)는 충돌로만 알림
        if (isUniqueViolation(e)) throw new ConflictError("같은 요청 ID나 세션의 수행률이 이미 기록됐습니다. 새로고침 후 다시 확인하세요");
        throw e;
      }
    },

    /**
     * 하루 정리 (F07·§4.7, #88): 지난 배정마다 사용자가 명시적으로 응답한 이번 수행률(안 했으면 0%)을 한 번에 적용합니다.
     * 소유자 잠금 안(exclusive)에서 쓰기 전에 모두 확인하고, 하나라도 걸리면 아무것도 적용하지 않음(같은 트랜잭션).
     *  1) 같은 request_id(사용자별)가 이미 적용됐으면: 같은 내용이면 처음 기록 그대로(duplicate), 다르면 RequestIdReusedError
     *  2) 배정이 이 사용자의 것이 아니거나 없으면 NotFoundError
     *  3) 끝나지 않은 배정(end > now) → BLOCK_NOT_PAST, 실행 중 세션 → SESSION_ACTIVE, 이미 연결된 기록 → BLOCK_ALREADY_REVIEWED
     *  4) 배정 시작 시각 순(같으면 split_index, 그다음 요청 순)으로 현재 잔여분에 recordProgress — 잔여 0이면 TASK_COMPLETED
     * 각 기록은 block_id·review_request_id를 남기고 request_id는 `${request_id}#${block_id}`.
     * 구현 가정: 그 배정에 수행률 없이 끝난(ENDED) 세션이 있으면 가장 늦게 끝난 것 하나에 기록을 연결 —
     * 나중에 같은 세션으로 수행률을 다시 내면 "세션당 수행률 하나"(409)로 막혀 같은 실행이 두 번 반영되지 않음.
     * 재계획은 하지 않음 — 서비스(submitDailyReview)가 같은 잠금 트랜잭션에서 한 번 함.
     */
    async submitReview(ownerId: string, input: ReviewInput, nowIso: string): Promise<ReviewResult> {
      const inp = ReviewInput.parse(input);
      const now = new Date(z.iso.datetime({ offset: true }).parse(nowIso));
      const rid = inp.request_id;
      const ids = inp.items.map((i) => i.block_id);

      try {
        return await exclusive(ownerId, async (tx): Promise<ReviewResult> => {
          // 1) 재전송 판정 (트랜잭션 안에서는 P2002 뒤 다시 조회할 수 없으므로 삽입 전에 확인)
          const prevRows = await tx.progressRecord.findMany({ where: { review_request_id: rid, task: courseWhere(ownerId) } });
          if (prevRows.length > 0) {
            // 배정은 기록의 block_id가 아니라 항목 request_id로 찾음 (배정이 지워져 SET NULL이 돼도 비교 가능)
            const byBlock = new Map(prevRows.map((r) => [r.request_id.slice(rid.length + 1), r]));
            const same =
              byBlock.size === inp.items.length &&
              inp.items.every((i) => {
                const r = byBlock.get(i.block_id);
                return r !== undefined && r.progress_percent === i.progress_percent && r.note === (i.note?.trim() || null);
              });
            if (!same) throw new RequestIdReusedError();
            return {
              request_id: rid,
              duplicate: true,
              items: inp.items.map((i) => {
                const r = byBlock.get(i.block_id)!;
                return { block_id: i.block_id, task_id: r.task_id, record: toProgressRecord(r) };
              }),
            };
          }

          // 2) 소유 확인
          const blocks = await tx.scheduleBlock.findMany({
            where: { block_id: { in: ids }, user_id: ownerId },
            include: { sessions: { include: { progress: { select: { record_id: true } } } } },
          });
          const blockById = new Map(blocks.map((b) => [b.block_id, b]));
          const missing = ids.filter((id) => !blockById.has(id));
          if (missing.length > 0) throw new NotFoundError(`배정(${missing.join(", ")})을 찾을 수 없습니다`);

          // 3) 배정 상태 확인 (요청 순)
          for (const id of ids) {
            const b = blockById.get(id)!;
            if (b.end_at.getTime() > now.getTime()) throw new ReviewBlockError("BLOCK_NOT_PAST", id);
            if (b.sessions.some((x) => x.status !== "ENDED")) throw new ReviewBlockError("SESSION_ACTIVE", id);
          }
          const reviewed = await tx.progressRecord.findFirst({ where: { block_id: { in: ids } }, select: { block_id: true } });
          if (reviewed?.block_id) throw new ReviewBlockError("BLOCK_ALREADY_REVIEWED", reviewed.block_id);

          // 4) 적용 — 구현 가정: 같은 Task의 여러 배정은 시작 시각 순 (곱셈이라 최종 잔여율은 같고, 기록 이력이 시간 순서를 따름)
          const order = inp.items
            .map((item, idx) => ({ item, idx, block: blockById.get(item.block_id)! }))
            .sort((a, b) => a.block.start_at.getTime() - b.block.start_at.getTime() || a.block.split_index - b.block.split_index || a.idx - b.idx);
          const records = new Map<string, ProgressRecord>();
          for (const { item, block } of order) {
            const before = toTask(await assertTaskOwned(tx, ownerId, block.task_id));
            if (before.remaining_percent === 0) throw new ReviewBlockError("TASK_COMPLETED", block.block_id);
            const endedSession = block.sessions
              .filter((x) => x.status === "ENDED" && x.progress === null)
              .sort((a, b) => (b.ended_at?.getTime() ?? 0) - (a.ended_at?.getTime() ?? 0))[0];
            const { record } = await applyProgressTx(tx, before, {
              request_id: reviewItemRequestId(rid, block.block_id),
              session_id: endedSession?.session_id ?? null,
              block_id: block.block_id,
              review_request_id: rid,
              progress_percent: item.progress_percent,
              note: item.note,
            });
            records.set(block.block_id, record);
          }
          return {
            request_id: rid,
            duplicate: false,
            items: inp.items.map((i) => {
              const record = records.get(i.block_id)!;
              return { block_id: i.block_id, task_id: record.task_id, record };
            }),
          };
        });
      } catch (e) {
        // 잠금을 거치지 않은 경로와 겹쳐 유일 제약(request_id·session_id)에 걸린 경우
        if (isUniqueViolation(e)) throw new ConflictError("같은 배정이나 세션의 수행률이 이미 기록됐습니다. 새로고침 후 다시 확인하세요");
        throw e;
      }
    },

    /** 하루 정리 판정용: 배정에 연결된 수행률 기록의 (block_id, 수행률). 소유자 범위, 조회만 */
    async listReviewMarks(ownerId: string): Promise<ReviewMark[]> {
      const rows = await c.progressRecord.findMany({
        where: { block_id: { not: null }, task: courseWhere(ownerId) },
        select: { block_id: true, progress_percent: true },
      });
      return rows.flatMap((r) => (r.block_id ? [{ block_id: r.block_id, progress_percent: r.progress_percent }] : []));
    },

    async listProgressRecords(ownerId: string, taskId?: string): Promise<ProgressRecord[]> {
      const rows = await c.progressRecord.findMany({
        where: { task: courseWhere(ownerId), ...(taskId ? { task_id: taskId } : {}) },
        // 한 트랜잭션(하루 정리)의 기록은 created_at이 같으므로 잔여율 내림차순으로 적용 순서를 복원 (같은 Task의 잔여율은 늘지 않음)
        orderBy: [{ created_at: "asc" }, { remaining_before: "desc" }, { remaining_after: "desc" }],
      });
      return rows.map(toProgressRecord);
    },

    /**
     * 예상시간 보정(F08, #185)용 실측 표본. 소유자 범위, 조회만. 기록 순(오래된 것부터).
     * 표본 = 타이머(종료된 같은 Task 세션)로 공부하고 직접 낸 수행률 응답 중 잔여율이 줄어든 것 + 예상시간(task_plan_meta) 있음.
     * - 하루 정리(review_request_id) 응답은 빼기: 배정의 마지막 세션이 붙지만, 그날 실제로 한 양과 시간이 맞는지 알 수 없음
     * - 실제 시간 = 이 응답의 세션 + 직전(세션이 붙은) 응답의 세션 뒤에 시작한, 자기 응답이 없는 그 Task의 종료 세션들의 학습시간 합.
     *   타이머를 껐다 켜며 한 블록을 여러 세션으로 공부하고 마지막 세션으로 응답해도 시간이 적게 잡히지 않음.
     */
    async listStudySpeedSamples(ownerId: string): Promise<StudySpeedSample[]> {
      const records = await c.progressRecord.findMany({
        where: { task: { ...courseWhere(ownerId), plan_meta: { isNot: null } }, session: { status: "ENDED" } },
        orderBy: [{ created_at: "asc" }, { record_id: "asc" }],
        select: {
          record_id: true,
          task_id: true,
          review_request_id: true,
          remaining_before: true,
          remaining_after: true,
          created_at: true,
          session: { select: { session_id: true, task_id: true, started_at: true } },
          task: { select: { course_id: true, activity: true, plan_meta: { select: { estimated_minutes: true } } } },
        },
      });
      const taskIds = [...new Set(records.map((r) => r.task_id))];
      const sessions = taskIds.length
        ? await c.executionSession.findMany({
            where: { task_id: { in: taskIds }, status: "ENDED" },
            select: { session_id: true, task_id: true, started_at: true, active_seconds: true, progress: { select: { record_id: true } } },
          })
        : [];
      // 세션이 붙은 응답을 세션 시작 순으로 — 응답 사이의 경계는 세션 시각끼리만 비교(기록 시각은 서버 시계라 섞지 않음)
      const timed = records
        .filter((r) => r.session && r.session.task_id === r.task_id)
        .sort((x, y) => x.session!.started_at.getTime() - y.session!.started_at.getTime());
      const prevStart = new Map<string, number>();
      const out: StudySpeedSample[] = [];
      for (const r of timed) {
        const start = r.session!.started_at.getTime();
        const since = prevStart.get(r.task_id) ?? -Infinity;
        prevStart.set(r.task_id, start);
        const done = toNumber(r.remaining_before) - toNumber(r.remaining_after);
        if (r.review_request_id !== null || done <= 0 || !r.task.plan_meta) continue;
        // 이 응답의 세션 + 직전 응답의 세션 이후에 시작한, 자기 응답이 없는 같은 Task의 종료 세션
        const active = sessions
          .filter((x) => x.task_id === r.task_id)
          .filter((x) => x.session_id === r.session!.session_id || (!x.progress && x.started_at.getTime() > since && x.started_at.getTime() < start))
          .reduce((sum, x) => sum + x.active_seconds, 0);
        if (active <= 0) continue;
        out.push(
          StudySpeedSample.parse({
            task_id: r.task_id,
            course_id: r.task.course_id,
            activity: r.task.activity,
            active_seconds: active,
            estimated_minutes: r.task.plan_meta.estimated_minutes,
            done_percent: done,
            recorded_at: iso(r.created_at),
          }),
        );
      }
      return out.sort((x, y) => Date.parse(x.recorded_at) - Date.parse(y.recorded_at));
    },

    /**
     * Task별 실제 완료 시각 (#96, 재계획 입력 completedTaskEnds). 소유자 범위, 조회만 (잠금 없음, 잠금 안에서는 r로 부르면 같은 트랜잭션).
     * 잔여율을 처음 0으로 만든 기록(remaining_before > 0, remaining_after = 0)만 — Task당 하나, 기록 순. LEARN·RECALL·REVIEW 모두.
     * 구현 가정(#96, 설계 정리 D2): 완료 시각은 실제로 공부를 끝낸 때에 가까운 값부터 고른다.
     *   1) 그 기록에 연결된 같은 Task의 종료 세션 ended_at (타이머로 끝낸 경우)
     *   2) 그 기록에 연결된 배정의 end_at (하루 정리·배정을 지정한 수행률 제출). 단 기록 시각보다 늦으면 기록 시각
     *      (앞으로의 배정을 미리 끝냈다고 응답한 경우 완료 시각이 미래가 되지 않게)
     *   3) 기록의 created_at (세션·배정 없이 낸 응답)
     *   하루 정리로 다음 날 응답해도 배정 시각이 남아 있으면 한국 날짜 기준 복습 간격이 하루 밀리지 않는다.
     *   0%·70% 응답, 타이머만 끝낸 세션(기록 없음)은 잔여율이 0이 아니므로 완료 시각이 없음.
     * 구현 가정(#96): 이미 0인 Task에 다시 0이 되는 기록은 생기지 않지만(100% 거부), 혹시 여럿이면 가장 이른 기록을 씀.
     */
    async listTaskCompletions(ownerId: string): Promise<TaskCompletion[]> {
      const rows = await c.progressRecord.findMany({
        where: { task: courseWhere(ownerId), remaining_after: 0, remaining_before: { gt: 0 } },
        orderBy: [{ created_at: "asc" }, { record_id: "asc" }],
        select: {
          task_id: true,
          record_id: true,
          created_at: true,
          session: { select: { task_id: true, status: true, ended_at: true } },
          block: { select: { end_at: true } },
        },
      });
      const first = new Map<string, TaskCompletion>();
      for (const r of rows) {
        if (first.has(r.task_id)) continue;
        const ended = r.session && r.session.task_id === r.task_id && r.session.status === "ENDED" ? r.session.ended_at : null;
        const blockEnd = r.block ? (r.block.end_at < r.created_at ? r.block.end_at : r.created_at) : null;
        const [at, source] = ended ? [ended, "SESSION_END"] as const : blockEnd ? [blockEnd, "BLOCK_END"] as const : [r.created_at, "RECORDED"] as const;
        first.set(r.task_id, TaskCompletion.parse({ task_id: r.task_id, record_id: r.record_id, completed_at: iso(at), source }));
      }
      return [...first.values()];
    },
  };
}

type RepositoryMethods = ReturnType<typeof buildRepository>;

/** runExclusive 안에서 넘겨받는 저장소: 잠금을 잡은 트랜잭션을 쓰고, 다시 잠그는 runExclusive는 없음 */
export type LockedRepository = RepositoryMethods & { readonly lockedOwnerId: string };

export type Repository = RepositoryMethods & {
  readonly lockedOwnerId: null;
  /**
   * ownerId 잠금을 잡은 한 트랜잭션 안에서 fn을 실행합니다. fn에는 같은 트랜잭션을 쓰는 저장소(r)를 넘깁니다.
   * fn이 실패하면 안에서 쓴 것은 모두 롤백됩니다. 잠금 대기가 길면 LockTimeoutError(409).
   * LLM 호출처럼 오래 걸리는 일은 fn 밖에서 하세요.
   */
  runExclusive<T>(ownerId: string, fn: (r: LockedRepository) => Promise<T>, opts?: ExclusiveOptions): Promise<T>;
};

export function createRepository(db: Db): Repository {
  const outer = buildRepository(db, null);
  // 잠금 안에서 바깥 저장소를 실수로 쓰면(조회 포함) 자기 교착·낡은 읽기·두 번째 연결 사용이 되므로 즉시 알림
  const guarded = Object.fromEntries(
    Object.entries(outer).map(([name, fn]) => [
      name,
      (...args: unknown[]) =>
        lockContext.getStore() ? Promise.reject(new RepositoryError(`${NESTED_LOCK_MESSAGE} (${name})`)) : (fn as (...a: unknown[]) => unknown)(...args),
    ]),
  ) as RepositoryMethods;
  return {
    ...guarded,
    lockedOwnerId: null,
    runExclusive: (ownerId, fn, opts) =>
      lockedTransaction(db, ownerId, (tx) => fn({ ...buildRepository(db, { tx, ownerId }), lockedOwnerId: ownerId }), opts),
  };
}
