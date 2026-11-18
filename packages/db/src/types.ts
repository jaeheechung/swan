/**
 * DB 전용 레코드 타입 — 구현 가정 (명세 §8.8 참고안)
 *
 * 공통 확정 스키마(Data 2·3·4·7)는 @swan/contracts에 있고, 여기 있는 것은 그 밖의
 * 배정·실행 세션·수행률 기록 등입니다. 팀 확정 전이므로 packages/contracts에 넣지 않습니다.
 * 저장소 계층은 DB 결과를 이 zod 스키마로 검증한 뒤 돌려줍니다.
 */
import { Id, RemainingPercent } from "@swan/contracts";
import { z } from "zod";

const IsoDateTime = z.iso.datetime({ offset: true });

export const ExternalSourceKind = z.enum(["SYLLABUS", "PSEUDO_SYLLABUS", "RECALL_PROBLEM_LIST"]);
export type ExternalSourceKind = z.infer<typeof ExternalSourceKind>;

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
