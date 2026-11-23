/**
 * DB 전용 레코드 타입 — 구현 가정 (명세 §8.8 참고안)
 *
 * 공통 확정 스키마(Data 2·3·4·7)는 @swan/contracts에 있고, 여기 있는 것은 그 밖의
 * 배정·실행 세션·수행률 기록 등입니다. 팀 확정 전이므로 packages/contracts에 넣지 않습니다.
 * 저장소 계층은 DB 결과를 이 zod 스키마로 검증한 뒤 돌려줍니다.
 */
import { Course, Id, PriorityLevel, RemainingPercent } from "@swan/contracts";
import { z } from "zod";

const IsoDateTime = z.iso.datetime({ offset: true });

export const ExternalSourceKind = z.enum(["SYLLABUS", "PSEUDO_SYLLABUS", "RECALL_PROBLEM_LIST"]);
export type ExternalSourceKind = z.infer<typeof ExternalSourceKind>;

/**
 * 과목 수정 입력 (F01, PATCH /api/courses/:courseId). 보낸 필드만 바꿈.
 * CourseInput.partial()은 쓰지 않음 — zod 4에서 priority_level 기본값(NORMAL)이 partial 뒤에도 채워져,
 * 이름만 바꿔도 HIGH 과목이 NORMAL로 초기화되고 중요도가 "바뀐" 것으로 보여 재계획까지 돔.
 * 이름·시험일 검증은 공통 Course 스키마 조각을 그대로 재사용 (#76 날짜 검증 수정이 자동 반영됨).
 * 구현 가정: 빈 객체·알 수 없는 키(course_id·owner_id 등)·null 값은 거부(400).
 */
export const CourseUpdate = z
  .strictObject({
    name: Course.shape.name.optional(),
    exam_date: Course.shape.exam_date.optional(),
    priority_level: PriorityLevel.optional(),
  })
  .refine((o) => Object.values(o).some((v) => v !== undefined), "바꿀 항목(name·exam_date·priority_level)을 하나 이상 보내세요");
export type CourseUpdate = z.infer<typeof CourseUpdate>;

/** 구현 가정: 7번 Task에 없는 계획용 보조값 */
export const TaskPlanMeta = z.object({
  task_id: Id,
  /** 블록 전체(잔여 100%)의 초기 예상 소요시간(분) */
  estimated_minutes: z.number().int().positive(),
  instruction_text: z.string().trim().min(1),
  rationale: z.string().nullable().default(null),
});
export type TaskPlanMeta = z.infer<typeof TaskPlanMeta>;

/** 구현 가정: 가용시간 구간 (Google Calendar 대신 수동 입력) */
export const AvailabilityWindow = z
  .object({ window_id: Id, start: IsoDateTime, end: IsoDateTime })
  .refine((w) => new Date(w.start) < new Date(w.end), "시작 시각이 종료 시각보다 빨라야 합니다");
export type AvailabilityWindow = z.infer<typeof AvailabilityWindow>;

/** 구현 가정: 시각별 배정 (Data §9 참고안) */
export const ScheduleBlockRecord = z.object({
  block_id: Id,
  task_id: Id,
  start: IsoDateTime,
  end: IsoDateTime,
  split_index: z.number().int().min(0),
});
export type ScheduleBlockRecord = z.infer<typeof ScheduleBlockRecord>;

export const HoldReason = z.enum(["NO_CAPACITY", "PREREQUISITE"]);
export type HoldReason = z.infer<typeof HoldReason>;

/** 구현 가정: 마지막 재계획에서 배치하지 못한 블록 (F10 보류 후보) */
export const HoldCandidate = z.object({ task_id: Id, reason: HoldReason, computed_at: IsoDateTime });
export type HoldCandidate = z.infer<typeof HoldCandidate>;

export const SessionStatus = z.enum(["RUNNING", "PAUSED", "ENDED"]);
export type SessionStatus = z.infer<typeof SessionStatus>;
export const TimerEventType = z.enum(["START", "PAUSE", "RESUME", "END"]);
export type TimerEventType = z.infer<typeof TimerEventType>;

export const TimerEvent = z.object({ type: TimerEventType, at: IsoDateTime });
export type TimerEvent = z.infer<typeof TimerEvent>;

/** 구현 가정: 실행 세션 (Data §10 참고안) */
export const ExecutionSession = z.object({
  session_id: Id,
  task_id: Id,
  block_id: Id.nullable(),
  status: SessionStatus,
  started_at: IsoDateTime,
  ended_at: IsoDateTime.nullable(),
  /** 정지 시간을 뺀 실제 학습시간(초). ENDED일 때 확정 */
  active_seconds: z.number().int().min(0),
  events: z.array(TimerEvent),
});
export type ExecutionSession = z.infer<typeof ExecutionSession>;

/** 수행률 응답 (사용자 입력) */
export const ProgressSubmission = z.object({
  /** 같은 응답을 한 번만 적용하기 위한 요청 ID (클라이언트가 생성) */
  request_id: z.string().min(8).max(100),
  task_id: Id,
  session_id: Id.nullable().default(null),
  /** 현재 잔여분 기준 0~100 정수 (1%p 단위) */
  progress_percent: z.number().int().min(0).max(100),
  note: z.string().max(2000).nullable().default(null),
});
export type ProgressSubmission = z.input<typeof ProgressSubmission>;

/**
 * 메모만 수정 요청 (§10.2 "메모만 수정", PATCH /api/tasks/:taskId/note).
 * 구현 가정: 상한은 ProgressSubmission.note와 같은 2,000자(trim 전 원문 기준), 빈 값·공백만이면 null로 지움.
 * 구현 가정: note 키는 필수 — 빈 본문({})으로 기존 메모가 실수로 지워지지 않게 (§8 "메모를 쓰지 않았다고 자동 삭제하지 않음").
 * 구현 가정: 다른 키(progress_percent 등)가 섞이면 거부 — 수행률이 반영됐다고 오해하지 않도록.
 */
export const ResumeNoteUpdate = z.strictObject({ note: z.string().max(2000).nullable() });
export type ResumeNoteUpdate = z.infer<typeof ResumeNoteUpdate>;

/** 구현 가정: 수행률 응답 기록 (Data §11·§12 참고안) */
export const ProgressRecord = z.object({
  record_id: Id,
  request_id: z.string(),
  task_id: Id,
  session_id: Id.nullable(),
  progress_percent: z.number().int().min(0).max(100),
  remaining_before: RemainingPercent,
  remaining_after: RemainingPercent,
  note: z.string().nullable(),
  created_at: IsoDateTime,
});
export type ProgressRecord = z.infer<typeof ProgressRecord>;

// ───────────────────────── 추가 블록 요청 (F09, #82) ─────────────────────────

/** 구현 가정(§11 추가 요청 통제, 이슈 #82 제안): 요청 텍스트 상한 2,000자 (trim 후, 메모 상한과 같음) */
export const EXTRA_TEXT_MAX = 2000;

/**
 * 추가 블록 요청 (사용자 입력, POST /api/extra-requests).
 * 구현 가정: request_id는 사용자마다 따로(같은 사용자 안에서만 유일), 형식은 ProgressSubmission과 같은 8~100자.
 * course_id를 생략·null로 보내면 최초 계획이 있는 과목 전체가 맥락. 다른 키는 거부(400).
 */
export const ExtraRequestInput = z.strictObject({
  request_id: z.string().min(8).max(100),
  text: z.string().trim().min(1, "추가 요청 내용이 비어 있습니다").max(EXTRA_TEXT_MAX),
  course_id: z
    .string()
    .min(1)
    .max(200)
    .nullish()
    .transform((v) => v ?? null),
});
export type ExtraRequestInput = z.input<typeof ExtraRequestInput>;
export type ParsedExtraRequest = z.output<typeof ExtraRequestInput>;

export const ExtraRequestStatus = z.enum(["PENDING", "COMPLETED", "FAILED"]);
export type ExtraRequestStatus = z.infer<typeof ExtraRequestStatus>;

/** 구현 가정: 추가 블록 요청 기록 (§8.8 "추가 블록 요청" 참고안) */
export const ExtraRequestRecord = z.object({
  request_id: z.string(),
  text: z.string(),
  course_id: Id.nullable(),
  status: ExtraRequestStatus,
  attempt: z.number().int().positive(),
  /** 이번 요청으로 만든 Task ID (순서 보존). COMPLETED일 때만 의미 */
  task_ids: z.array(Id),
  error_code: z.string().nullable(),
  claimed_at: IsoDateTime,
  completed_at: IsoDateTime.nullable(),
  created_at: IsoDateTime,
});
export type ExtraRequestRecord = z.infer<typeof ExtraRequestRecord>;
