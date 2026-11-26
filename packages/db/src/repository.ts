/**
 * 저장소 계층 (백엔드)
 *
 * - API 라우트는 Prisma를 직접 다루지 않고 이 계층만 씁니다.
 * - 돌려주는 값은 전부 zod로 검증한 공통 타입(@swan/contracts) 또는 DB 전용 타입(./types)입니다.
 * - 저장 전 검증: 공통 스키마(zod) + validatePlanData(참조·소속·중복)를 모두 통과해야 저장합니다.
 * - 수행률 처리는 recordProgress / applyProgress만 사용합니다 (LLM 사용 금지).
 * - 사용자 구분은 ownerId 하나로 합니다. 구현 가정: 로그인 없이 데모 사용자 한 명.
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
  CourseInput,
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
  ExtraRequestInProgressError,
  NotFoundError,
  PlanValidationError,
  RepositoryError,
  RequestIdReusedError,
  ReviewBlockError,
  SourceNotReplaceableError,
} from "./errors";
import { Prisma } from "./generated/prisma/client";
import {
  fromIsoDate,
  iso,
  taskInclude,
  toAvailabilityWindow,
  toCalendarBusyInterval,
  toCoreConflict,
  toCoreConflictChoice,
  toChapter,
  toCourse,
  toExecutionSession,
  toExtraRequest,
  toHoldCandidate,
  toNumber,
  toProblemSet,
  toProgressRecord,
  toQuestionItem,
  toScheduleBlock,
  toStudyUnit,
  toTask,
  toTaskPlanMeta,
} from "./mappers";
import { type ExclusiveOptions, lockContext, lockedTransaction, NESTED_LOCK_MESSAGE, type Tx } from "./lock";
import { computeActiveSeconds, nextStatus } from "./timer";
import {
  type AvailabilityWindow,
  type CalendarBusyInterval,
  type ConflictPlan,
  CoreConflictRecord,
  type CoreConflictChoice,
  CourseUpdate,
  type ExecutionSession,
  ExternalSourceKind,
  ExtraRequestInput,
  type ExtraRequestRecord,
  type ParsedExtraRequest,
  type HoldCandidate,
  HoldReason,
  type ProgressRecord,
  ProgressSubmission,
  ResumeNoteUpdate,
  ReviewInput,
  type ScheduleBlockRecord,
  SyllabusUploadRecord,
  TaskCompletion,
  WeeklyAvailabilitySlot,
  TaskPlanMeta,
  type TimerEventType,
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

/** 기존 계획에 더할 공통 스키마 데이터 (과목은 createCourse로 따로 등록) */
export const PlanAdditions = z.object({
  chapters: z.array(Chapter).default([]),
  units: z.array(StudyUnit).default([]),
  problemSets: z.array(ProblemSet).default([]),
  questions: z.array(QuestionItem).default([]),
  tasks: z.array(Task).default([]),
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
  .refine((w) => new Date(w.start) < new Date(w.end), "시작 시각이 종료 시각보다 빨라야 합니다");
export type WindowInput = z.input<typeof WindowInput>;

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
export function splitForReplacement(plan: PlanData, courseId: string, kind: ExternalSourceKind): { removed: ReplacedRows; kept: PlanData } {
  const syllabus = kind !== "RECALL_PROBLEM_LIST";
  const chapters = syllabus ? plan.chapters.filter((c) => c.course_id === courseId) : [];
  const chapterIds = new Set(chapters.map((c) => c.chapter_id));
  const units = plan.units.filter((u) => chapterIds.has(u.chapter_id));
  const problemSets = plan.problemSets.filter((p) => p.course_id === courseId);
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

// ───────────────────────── 추가 블록 요청 기록 (F09, #82) ─────────────────────────

/**
 * 구현 가정: 추가 요청 처리(PENDING) 임대 2분. 넘으면 처리 중이던 프로세스가 죽은 것으로 보고 같은 request_id 재전송이
 * attempt + 1로 이어받음(영구 409 방지). TODO(LLM 파트): 실제 LLM 호출 타임아웃이 정해지면 그보다 길게 맞춤
 */
export const EXTRA_CLAIM_LEASE_MS = 120_000;

/** 접수 결과: 이번 호출이 처리 권한을 얻었거나(CLAIMED), 이미 끝난 요청이라 결과를 재사용(COMPLETED) */
export type ExtraRequestClaim = { state: "CLAIMED"; attempt: number } | { state: "COMPLETED"; record: ExtraRequestRecord };

/** 저장된 요청과 내용(text·course_id)이 다르면 RequestIdReusedError (순수 함수, 서비스의 잠금 밖 빠른 확인과 공용) */
export function assertSameExtraRequest(row: Pick<ExtraRequestRecord, "text" | "course_id">, input: ParsedExtraRequest): void {
  if (row.text !== input.text || row.course_id !== input.course_id) throw new RequestIdReusedError();
}

// ───────────────────────── 저장소 ─────────────────────────

function buildRepository(db: Db, scope: Scope) {
  /** 모든 조회는 c로 (잠금 안이면 같은 트랜잭션) */
  const c: Client = scope?.tx ?? db;
  /** 여러 문장을 원자적으로: 바깥이면 새 트랜잭션, 잠금 안이면 그 트랜잭션 그대로 */
  const inTx = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => (scope ? fn(scope.tx) : db.$transaction(fn));
  /** 소유자 잠금이 필요한 쓰기: 바깥이면 잠금 트랜잭션을 새로, 잠금 안이면 같은 소유자인지만 확인 */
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
        // 추가 요청 기록도 지움 — 남기면 옛 request_id 재전송이 사라진 task_ids를 되돌려줌 (#82)
        await tx.extraRequest.deleteMany({ where: { owner_id: userId } });
        await tx.scheduleBlock.deleteMany({ where: { user_id: userId } });
        await tx.availabilityWindow.deleteMany({ where: { user_id: userId } });
        await tx.calendarBusyInterval.deleteMany({ where: { user_id: userId } });
        await tx.coreConflict.deleteMany({ where: { owner_id: userId } });
        await tx.coreConflictChoice.deleteMany({ where: { owner_id: userId } });
        await tx.weeklyAvailabilitySlot.deleteMany({ where: { user_id: userId } });
        await tx.course.deleteMany({ where: { owner_id: userId } });
      });
    },

    // ── 2번 Course (F01) ──
    async createCourse(ownerId: string, input: CourseInput): Promise<Course> {
      const parsed = CourseInput.parse(input);
      const row = await c.course.create({
        data: {
          course_id: newId("course"),
          owner_id: ownerId,
          name: parsed.name,
          exam_date: fromIsoDate(parsed.exam_date),
          priority_level: parsed.priority_level,
        },
      });
      return toCourse(row);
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
        const updated = await tx.course.update({
          where: { course_id: courseId },
          data: {
            ...(p.name !== undefined ? { name: p.name } : {}),
            ...(p.exam_date !== undefined ? { exam_date: fromIsoDate(p.exam_date) } : {}),
            ...(p.priority_level !== undefined ? { priority_level: p.priority_level } : {}),
          },
        });
        return { before: toCourse(row), course: toCourse(updated) };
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
        const { removed, kept } = splitForReplacement(existing, courseId, inp.kind);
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
        if (removed.problemSets.length) await tx.problemSet.deleteMany({ where: { course_id: courseId } });
        if (removed.chapters.length) await tx.chapter.deleteMany({ where: { course_id: courseId } });
        await insertPlanRows(tx, add);
        return { removed: countRemoved(removed), kept_existing: false, plan: await loadPlanDataWith(tx, ownerId) };
      });
    },

    // ── 3·4·7번 계획 데이터 ──
    loadPlanData: (ownerId: string) => inTx((tx) => loadPlanDataWith(tx, ownerId)),

    async courseHasTasks(ownerId: string, courseId: string): Promise<boolean> {
      return (await c.task.count({ where: { course_id: courseId, ...courseWhere(ownerId) } })) > 0;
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

    async listTaskMeta(ownerId: string): Promise<TaskPlanMeta[]> {
      const rows = await c.taskPlanMeta.findMany({ where: { task: courseWhere(ownerId) } });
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
    async replaceCalendarBusy(ownerId: string, intervals: WindowInput[]): Promise<CalendarBusyInterval[]> {
      const parsed = z.array(WindowInput).parse(intervals);
      return exclusive(ownerId, async (tx) => {
        await tx.calendarBusyInterval.deleteMany({ where: { user_id: ownerId } });
        await tx.calendarBusyInterval.createMany({
          data: parsed.map((w) => ({ busy_id: newId("busy"), user_id: ownerId, start_at: new Date(w.start), end_at: new Date(w.end) })),
        });
        const rows = await tx.calendarBusyInterval.findMany({ where: { user_id: ownerId }, orderBy: [{ start_at: "asc" }, { end_at: "asc" }] });
        return rows.map(toCalendarBusyInterval);
      });
    },

    async listCalendarBusy(ownerId: string): Promise<CalendarBusyInterval[]> {
      const rows = await c.calendarBusyInterval.findMany({ where: { user_id: ownerId }, orderBy: [{ start_at: "asc" }, { end_at: "asc" }] });
      return rows.map(toCalendarBusyInterval);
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
     * 재계획 결과 반영.
     * 구현 가정: 이미 끝난 배정(end ≤ now)은 기록으로 남기고, 앞으로의 배정 중 실행 중 세션이 없는 것만 새로 바꿉니다.
     * 진행 시간 중에 세션을 일찍 끝낸 배정은 지우지 않고 종료 시각을 now로 줄여 남깁니다.
     * 실행 기록(세션·수행률)은 배정이 지워져도 task_id로 남습니다.
     */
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
          const prev = await tx.progressRecord.findUnique({ where: { request_id: s.request_id } });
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

    // ── 추가 블록 요청 기록 (F09, #82) — 모두 소유자 범위 (PK = owner_id + request_id) ──

    /** 조회만 (잠금 없음, 잠금 안에서는 r로 부르면 같은 트랜잭션) */
    async getExtraRequest(ownerId: string, requestId: string): Promise<ExtraRequestRecord | null> {
      const row = await c.extraRequest.findUnique({ where: { owner_id_request_id: { owner_id: ownerId, request_id: requestId } } });
      return row ? toExtraRequest(row) : null;
    },

    /**
     * 추가 요청 접수. 같은 사용자의 접수는 소유자 잠금으로 직렬화(exclusive) → 같은 request_id가 동시에 와도 둘째는 첫째가
     * 커밋한 PENDING을 봄. 트랜잭션 안이라 P2002 뒤 다시 조회할 수 없으므로 삽입 전에 확인(#84).
     *  - 없음 → PENDING·attempt 1로 만들고 CLAIMED
     *  - 내용(text·course_id)이 다름 → RequestIdReusedError(409)
     *  - COMPLETED → 저장된 결과를 돌려줌(에이전트 재호출 없음)
     *  - PENDING이고 임대(EXTRA_CLAIM_LEASE_MS) 안 → ExtraRequestInProgressError(409)
     *  - PENDING 임대 만료 또는 FAILED → attempt + 1, PENDING으로 이어받아 CLAIMED (실패한 시도는 아무것도 저장하지 않았음)
     */
    async claimExtraRequest(ownerId: string, input: ExtraRequestInput, nowInput: string): Promise<ExtraRequestClaim> {
      const inp = ExtraRequestInput.parse(input);
      const now = new Date(z.iso.datetime({ offset: true }).parse(nowInput));
      const key = { owner_id_request_id: { owner_id: ownerId, request_id: inp.request_id } };
      try {
        return await exclusive(ownerId, async (tx): Promise<ExtraRequestClaim> => {
          const row = await tx.extraRequest.findUnique({ where: key });
          if (!row) {
            await tx.extraRequest.create({
              data: { owner_id: ownerId, request_id: inp.request_id, text: inp.text, course_id: inp.course_id, status: "PENDING", attempt: 1, claimed_at: now },
            });
            return { state: "CLAIMED", attempt: 1 };
          }
          const prev = toExtraRequest(row);
          assertSameExtraRequest(prev, inp);
          if (prev.status === "COMPLETED") return { state: "COMPLETED", record: prev };
          if (prev.status === "PENDING" && row.claimed_at.getTime() + EXTRA_CLAIM_LEASE_MS > now.getTime()) {
            throw new ExtraRequestInProgressError();
          }
          const attempt = prev.attempt + 1;
          await tx.extraRequest.update({ where: key, data: { status: "PENDING", attempt, claimed_at: now, error_code: null, task_ids: [] } });
          return { state: "CLAIMED", attempt };
        });
      } catch (e) {
        // 잠금을 거치지 않은 경로와 겹쳐 PK에 걸린 경우 (정상 경로에서는 잠금 안 확인이 먼저 걸러 냄)
        if (isUniqueViolation(e)) throw new ExtraRequestInProgressError();
        throw e;
      }
    },

    /**
     * 처리 완료 표시 (task_ids는 순서 보존, 빈 배열 = 빈 결과). 이 시도(attempt)가 아직 PENDING일 때만 —
     * 임대 만료로 다른 시도가 이어받았으면 ConflictError(서비스가 먼저 확인하므로 안전장치).
     * 서비스는 블록 저장·재계획과 같은 잠금 트랜잭션(r)에서 부름 → 어느 하나라도 실패하면 함께 롤백.
     */
    async completeExtraRequest(ownerId: string, requestId: string, attempt: number, taskIds: string[], nowInput: string): Promise<ExtraRequestRecord> {
      const now = new Date(z.iso.datetime({ offset: true }).parse(nowInput));
      const ids = z.array(z.string().min(1)).parse(taskIds);
      return exclusive(ownerId, async (tx) => {
        const { count } = await tx.extraRequest.updateMany({
          where: { owner_id: ownerId, request_id: requestId, status: "PENDING", attempt },
          data: { status: "COMPLETED", task_ids: ids, completed_at: now, error_code: null },
        });
        if (count !== 1) throw new ConflictError("다른 시도가 이 추가 요청을 이어받았습니다. 같은 요청 ID로 다시 보내면 결과를 받습니다");
        const row = await tx.extraRequest.findUniqueOrThrow({ where: { owner_id_request_id: { owner_id: ownerId, request_id: requestId } } });
        return toExtraRequest(row);
      });
    },

    /**
     * 실패 표시 (진단용 error_code). 의도적으로 소유자 잠금 밖의 한 행 조건부 UPDATE — 실패 경로가 잠금 대기 409로 또 실패하지
     * 않게 하고, 롤백된 트랜잭션과 무관하게 남게 함. 이 시도(attempt)가 아직 PENDING일 때만 바꾸고, 아니면(이어받은 다른 시도·
     * 이미 완료·기록이 지워짐) 조용히 무시.
     */
    async failExtraRequest(ownerId: string, requestId: string, attempt: number, errorCode: string): Promise<void> {
      await c.extraRequest.updateMany({
        where: { owner_id: ownerId, request_id: requestId, status: "PENDING", attempt },
        data: { status: "FAILED", error_code: errorCode },
      });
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

    /**
     * 추가 블록 요청(F09)으로 만든 task_id (#96, 단원 학습 완료 판단에서 보강 학습을 가리는 데 씀). 소유자 범위, 조회만.
     * 완료(COMPLETED)한 요청의 task_ids만 — 처리 중·실패한 요청은 블록을 저장하지 않았음.
     * 구현 가정: 데모 초기화가 추가 요청 기록을 지우면(그때 블록도 함께 지워짐) 여기서도 빠짐.
     */
    async listSupplementalTaskIds(ownerId: string): Promise<string[]> {
      const rows = await c.extraRequest.findMany({ where: { owner_id: ownerId, status: "COMPLETED" }, select: { task_ids: true } });
      return rows.flatMap((r) => r.task_ids);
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
