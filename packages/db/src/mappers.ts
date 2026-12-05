/**
 * DB 행 → 공통 타입 변환. 결과는 반드시 zod로 검증한 뒤 돌려줍니다.
 * (DB 전용 열 owner_id·created_at 등은 공통 타입에서 빠집니다)
 */
import {
  Chapter,
  Course,
  type PriorityLevel,
  ProblemSet,
  QuestionItem,
  StudyUnit,
  Task,
} from "@swan/contracts";
import { z } from "zod";
import type * as P from "./generated/prisma/client";
import {
  AvailabilityWindow,
  CalendarBusyInterval,
  ClassSlot,
  FixedEventExclusion,
  type GoogleCalendarConnection,
  TimetableSource,
  ManualUnavailable,
  CoreConflictChoice,
  CoreConflictRecord,
  ExecutionSession,
  HoldCandidate,
  ProgressRecord,
  ReplanEventRecord,
  ScheduleBlockRecord,
  TaskPlanMeta,
} from "./types";

type Decimalish = { toString(): string };

export const toNumber = (d: Decimalish): number => Number(d.toString());
export const iso = (d: Date): string => d.toISOString();
/** DB의 DATE 열(UTC 자정) → YYYY-MM-DD */
export const toIsoDate = (d: Date): string => d.toISOString().slice(0, 10);
/**
 * YYYY-MM-DD → DATE 열에 넣을 Date.
 * 달력에 없는 날짜(2026-02-30·2026-13-01 등)는 다른 날짜로 바뀌거나 Invalid Date가 되므로, 되돌린 값이 같은지 확인해
 * 400(VALIDATION)으로 거부 (#76). 공통 IsoDate는 모양만 검사함 — 계약을 바꾸지 않고 저장 직전에 막음.
 */
export function fromIsoDate(s: string, path: (string | number)[] = ["exam_date"]): Date {
  const d = new Date(`${s}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || toIsoDate(d) !== s) {
    throw new z.ZodError([{ code: "custom", path, message: "달력에 있는 날짜(YYYY-MM-DD)여야 합니다", input: s }]);
  }
  return d;
}

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

/**
 * 시험 종료 시각 검사 (#146). 한국 시각 날짜가 시험일과 같고, 그날 0시(KST)보다 늦어야 함 —
 * 스케줄러 examDayPeriods가 "시험일 0시 이후"가 아니면 RangeError를 던지므로 저장 전에 막음.
 * 구현 가정: 시험일이 바뀌면 저장된 종료 시각도 새 시험일에 맞아야 함(함께 보내거나 null로 지움) — 자동으로 지우지 않음.
 */
export function assertExamEndOnExamDate(examDate: string, examEnd: Date | null): void {
  if (examEnd === null) return;
  const kstDate = new Date(examEnd.getTime() + KST_OFFSET_MS).toISOString().slice(0, 10);
  const dayStart = Date.parse(`${examDate}T00:00:00+09:00`);
  if (kstDate !== examDate || !(examEnd.getTime() > dayStart)) {
    throw new z.ZodError([{
      code: "custom",
      path: ["exam_end_at"],
      message: `시험 종료 시각(${examEnd.toISOString()})은 한국 시각으로 시험일(${examDate}) 0시 이후 그날 안이어야 합니다. 시험일을 바꿨다면 종료 시각도 함께 보내거나 null로 지우세요`,
      input: examEnd.toISOString(),
    }]);
  }
}

/** 시험 시작 시각 검사 (#146): 종료 시각이 있어야 하고, 시험일 0시(KST)부터 종료 시각 전까지 */
export function assertExamStart(examDate: string, examStart: Date | null, examEnd: Date | null): void {
  if (examStart === null) return;
  const fail = (message: string) => new z.ZodError([{ code: "custom", path: ["exam_start_at"], message, input: examStart.toISOString() }]);
  if (examEnd === null) throw fail("시험 시작 시각을 적으려면 종료 시각도 함께 적어야 합니다");
  if (examStart >= examEnd) throw fail("시험 시작 시각은 종료 시각보다 빨라야 합니다");
  if (examStart.getTime() < Date.parse(`${examDate}T00:00:00+09:00`)) throw fail(`시험 시작 시각은 한국 시각으로 시험일(${examDate}) 안이어야 합니다`);
}

/** DB의 exam_end_at → 응답용 UTC ISO 문자열(없으면 null) */
export const toExamEnd = (d: Date | null): string | null => (d ? d.toISOString() : null);

export function toCourse(row: P.Course): Course {
  return Course.parse({
    course_id: row.course_id,
    name: row.name,
    exam_date: toIsoDate(row.exam_date),
    priority_level: row.priority_level satisfies PriorityLevel,
  });
}

export const toChapter = (row: P.Chapter): Chapter =>
  Chapter.parse({ chapter_id: row.chapter_id, course_id: row.course_id, name: row.name });

export const toStudyUnit = (row: P.StudyUnit): StudyUnit =>
  StudyUnit.parse({ unit_id: row.unit_id, chapter_id: row.chapter_id, name: row.name, display_order: row.display_order });

export const toProblemSet = (row: P.ProblemSet): ProblemSet =>
  ProblemSet.parse({
    problem_set_id: row.problem_set_id,
    course_id: row.course_id,
    label: row.label,
    question_range_raw: row.question_range_raw,
  });

export type QuestionRow = P.QuestionItem & { unit_links: P.QuestionItemUnit[] };

export const toQuestionItem = (row: QuestionRow): QuestionItem =>
  QuestionItem.parse({
    question_id: row.question_id,
    problem_set_id: row.problem_set_id,
    label: row.label,
    unit_ids: [...row.unit_links].sort((a, b) => a.position - b.position).map((l) => l.unit_id),
  });

export type TaskRow = P.Task & { required_units: P.TaskRequiredUnit[]; items: P.TaskItem[] };

export const taskInclude = {
  required_units: true,
  items: true,
} as const;

export function toTask(row: TaskRow): Task {
  return Task.parse({
    task_id: row.task_id,
    series_id: row.series_id,
    course_id: row.course_id,
    activity: row.activity,
    round_no: row.round_no,
    tier: row.tier,
    required_unit_ids: [...row.required_units].sort((a, b) => a.position - b.position).map((r) => r.unit_id),
    review_anchor_task_id: row.review_anchor_task_id,
    remaining_percent: toNumber(row.remaining_percent),
    resume_note: row.resume_note,
    items: [...row.items]
      .sort((a, b) => a.order - b.order)
      .map((i) => ({ item_id: i.item_id, task_id: i.task_id, scope_ref: { kind: i.scope_kind, id: i.scope_id }, order: i.order })),
  });
}

export const toTaskPlanMeta = (row: P.TaskPlanMeta): TaskPlanMeta =>
  TaskPlanMeta.parse({
    task_id: row.task_id,
    estimated_minutes: row.estimated_minutes,
    instruction_text: row.instruction_text,
    rationale: row.rationale,
  });

export const toAvailabilityWindow = (row: P.AvailabilityWindow): AvailabilityWindow =>
  AvailabilityWindow.parse({ window_id: row.window_id, start: iso(row.start_at), end: iso(row.end_at) });

export const toCoreConflict = (row: P.CoreConflict): CoreConflictRecord =>
  CoreConflictRecord.parse({
    conflict_id: row.conflict_id,
    task_ids: row.task_ids,
    options: row.options,
    chosen_task_id: row.chosen_task_id,
    computed_at: iso(row.computed_at),
  });

export const toReplanEvent = (row: P.ReplanEvent): ReplanEventRecord =>
  ReplanEventRecord.parse({ event_id: row.event_id, at: iso(row.at), trigger: row.trigger, summary: row.summary });

export const toCoreConflictChoice = (row: P.CoreConflictChoice): CoreConflictChoice =>
  CoreConflictChoice.parse({ task_ids: [row.task_a_id, row.task_b_id], kept_task_id: row.kept_task_id, chosen_at: iso(row.chosen_at) });

export const toCalendarBusyInterval = (row: P.CalendarBusyInterval): CalendarBusyInterval =>
  CalendarBusyInterval.parse({ busy_id: row.busy_id, start: iso(row.start_at), end: iso(row.end_at), title: row.title, event_key: row.event_key });

export const toManualUnavailable = (row: P.ManualUnavailable): ManualUnavailable =>
  ManualUnavailable.parse({ unavailable_id: row.unavailable_id, start: iso(row.start_at), end: iso(row.end_at) });

export const toScheduleBlock = (row: P.ScheduleBlock): ScheduleBlockRecord =>
  ScheduleBlockRecord.parse({
    block_id: row.block_id,
    task_id: row.task_id,
    start: iso(row.start_at),
    end: iso(row.end_at),
    split_index: row.split_index,
  });

export const toHoldCandidate = (row: P.HoldCandidate): HoldCandidate =>
  HoldCandidate.parse({ task_id: row.task_id, reason: row.reason, computed_at: iso(row.computed_at) });

export type SessionRow = P.ExecutionSession & { events: P.TimerEvent[] };

export const toExecutionSession = (row: SessionRow): ExecutionSession =>
  ExecutionSession.parse({
    session_id: row.session_id,
    task_id: row.task_id,
    block_id: row.block_id,
    status: row.status,
    started_at: iso(row.started_at),
    ended_at: row.ended_at ? iso(row.ended_at) : null,
    active_seconds: row.active_seconds,
    events: [...row.events].sort((a, b) => a.at.getTime() - b.at.getTime()).map((e) => ({ type: e.type, at: iso(e.at) })),
  });

export const toProgressRecord = (row: P.ProgressRecord): ProgressRecord =>
  ProgressRecord.parse({
    record_id: row.record_id,
    request_id: row.request_id,
    task_id: row.task_id,
    session_id: row.session_id,
    block_id: row.block_id,
    progress_percent: row.progress_percent,
    remaining_before: toNumber(row.remaining_before),
    remaining_after: toNumber(row.remaining_after),
    note: row.note,
    created_at: iso(row.created_at),
  });


export const toClassSlot = (row: P.ClassSlot): ClassSlot =>
  ClassSlot.parse({
    slot_id: row.slot_id,
    name: row.name,
    place: row.place,
    professor: row.professor,
    weekday: row.weekday,
    start_minute: row.start_minute,
    end_minute: row.end_minute,
  });

export const toTimetableSource = (row: P.TimetableSource): TimetableSource =>
  TimetableSource.parse({ provider: row.provider, url: row.url, label: row.label, imported_at: iso(row.imported_at) });

export const toGoogleCalendarConnection = (row: P.GoogleCalendarConnection): GoogleCalendarConnection => ({
  email: row.email,
  refresh_token: row.refresh_token,
  access_token: row.access_token,
  access_expires_at: row.access_expires_at ? iso(row.access_expires_at) : null,
  connected_at: iso(row.connected_at),
  last_synced_at: row.last_synced_at ? iso(row.last_synced_at) : null,
});

export const toFixedEventExclusion = (row: P.FixedEventExclusion): FixedEventExclusion =>
  FixedEventExclusion.parse({ exclusion_id: row.exclusion_id, kind: row.kind, ref_key: row.ref_key, title: row.title, start: iso(row.start_at), end: iso(row.end_at) });
