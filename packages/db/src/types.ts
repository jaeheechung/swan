/**
 * DB 전용 레코드 타입 — 구현 가정 (명세 §8.8 참고안)
 *
 * 공통 확정 스키마(Data 2·3·4·7)는 @swan/contracts에 있고, 여기 있는 것은 그 밖의
 * 배정·실행 세션·수행률 기록 등입니다. 팀 확정 전이므로 packages/contracts에 넣지 않습니다.
 * 저장소 계층은 DB 결과를 이 zod 스키마로 검증한 뒤 돌려줍니다.
 */
import { Activity, Course, CourseInput, Id, PriorityLevel, RemainingPercent } from "@swan/contracts";
import { z } from "zod";

const IsoDateTime = z.iso.datetime({ offset: true });

export const ExternalSourceKind = z.enum(["SYLLABUS", "PSEUDO_SYLLABUS", "RECALL_PROBLEM_LIST"]);
export type ExternalSourceKind = z.infer<typeof ExternalSourceKind>;

/**
 * 실제 실라버스 파일 업로드 원본 기록 (#168, 구현 가정). 파일 내용은 저장하지 않고 이름·형식·크기·SHA-256만 남김
 * (업로드 한도 최대 4MB·강의계획서 개인정보 — 해석 뒤 다시 읽는 곳이 없음). 형식·개수·크기 제한은 API·에이전트가 먼저 확인.
 * 파일과 텍스트 중 하나 이상. 텍스트·시험범위는 앞뒤 공백을 지우고, 비면 null로 저장
 */
export const SyllabusUploadFile = z.object({
  name: z.string().trim().min(1).max(255),
  mime_type: z.string().min(1),
  size_bytes: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/, "sha256은 소문자 16진수 64자여야 합니다"),
});
export type SyllabusUploadFile = z.infer<typeof SyllabusUploadFile>;
const OptionalText = z
  .string()
  .nullish()
  .transform((v) => v?.trim() || null);
export const SyllabusUploadRecord = z
  .object({ files: z.array(SyllabusUploadFile), text: OptionalText, exam_scope: OptionalText })
  .refine((v) => v.files.length > 0 || v.text !== null, "실라버스 파일이나 텍스트를 하나 이상 넣어 주세요");
export type SyllabusUploadRecord = z.input<typeof SyllabusUploadRecord>;

/**
 * 시험 종료 시각 (#146, DB 전용 — 공통 Course 스키마는 바꾸지 않음).
 * 구현 가정: 출처는 학생 본인 입력(과목 등록·수정 때 선택). 시간대가 있는 ISO 8601(예: 2026-12-14T15:15:00+09:00)만 받고,
 * 저장은 timestamptz(같은 순간), 응답은 UTC ISO(Z). 한국 시각 날짜가 그 과목의 exam_date와 같고 그날 0시보다 늦어야 함
 * (저장소가 최종 시험일과 함께 검사 — assertExamEndOnExamDate). null은 "모름/지움".
 */
export const ExamEndAt = IsoDateTime.nullable();
export type ExamEndAt = z.infer<typeof ExamEndAt>;

/**
 * 과목명 최대 길이 (#278, DB 전용 입력에만 — 공통 Course 스키마는 바꾸지 않음).
 * 구현 가정: 100자 (앞뒤 공백을 뺀 길이). 머리글 D-day·과목 목록·주차 화면에 표시할 수 있는 길이. 화면 입력의 maxLength도 같은 값.
 */
export const COURSE_NAME_MAX = 100;
const CourseName = Course.shape.name.max(COURSE_NAME_MAX, `과목명은 ${COURSE_NAME_MAX}자 이하로 적어 주세요`);

/** 과목 등록 입력 (F01, POST /api/courses): 공통 CourseInput + 선택 exam_start_at·exam_end_at (시작은 종료가 있을 때만, 종료보다 앞). 과목명은 COURSE_NAME_MAX자 이하 */
export const CourseCreate = CourseInput.extend({ name: CourseName, exam_start_at: ExamEndAt.optional(), exam_end_at: ExamEndAt.optional() });
export type CourseCreate = z.input<typeof CourseCreate>;

/**
 * 과목 수정 입력 (F01, PATCH /api/courses/:courseId). 보낸 필드만 바꿈.
 * CourseInput.partial()은 쓰지 않음 — zod 4에서 priority_level 기본값(NORMAL)이 partial 뒤에도 채워져,
 * 이름만 바꿔도 HIGH 과목이 NORMAL로 초기화되고 중요도가 "바뀐" 것으로 보여 재계획까지 돔.
 * 이름·시험일 검증은 공통 Course 스키마 조각을 그대로 재사용 (#76 날짜 검증 수정이 자동 반영됨). 이름은 COURSE_NAME_MAX자 상한을 더함(#278).
 * 구현 가정: 빈 객체·알 수 없는 키(course_id·owner_id 등)·null 값은 거부(400). 단 exam_start_at·exam_end_at의 null은 지우기(#146).
 */
export const CourseUpdate = z
  .strictObject({
    name: CourseName.optional(),
    exam_date: Course.shape.exam_date.optional(),
    priority_level: PriorityLevel.optional(),
    /** #146: null을 보내면 시험 종료 시각을 지움 (다른 필드의 null은 여전히 거부) */
    exam_end_at: ExamEndAt.optional(),
    /** #146: 시험 시작 시각. 종료 시각을 null로 지우면 시작 시각도 함께 지워짐 */
    exam_start_at: ExamEndAt.optional(),
  })
  .refine((o) => Object.values(o).some((v) => v !== undefined), "바꿀 항목(name·exam_date·priority_level·exam_start_at·exam_end_at)을 하나 이상 보내세요");
export type CourseUpdate = z.infer<typeof CourseUpdate>;

/**
 * 구현 가정(#191): 실라버스 해석이 돌려준 중단원별 분량 근거(강의계획서의 주 수). 에이전트 UnitWorkload와 같은 모양·범위.
 * 공통 StudyUnit이 아니라 DB 전용 보조값 — 최초 계획 때 buildInitialTasks의 unit_workloads로 넘김.
 */
export const UnitWorkload = z.object({ unit_id: Id, weeks: z.number().positive().max(52) });
export type UnitWorkload = z.infer<typeof UnitWorkload>;

/**
 * 구현 가정(#85): 서비스 에이전트 호출 예약 — LLM을 부르기 전에 "진행 중" 행을 먼저 남김.
 * 같은 사용자의 최근 1시간 예약(진행 중 포함)이 limit 이상이면 남기지 않고 거부.
 */
export const AgentCallReservation = z.object({
  step: z.string().min(1).max(50),
  started_at: IsoDateTime,
  /** 이 시각 이후 시작한 호출을 셈 (보통 started_at − 1시간) */
  since: IsoDateTime,
  limit: z.number().int().min(1),
});
export type AgentCallReservation = z.infer<typeof AgentCallReservation>;

/** 예약 결과: 남긴 행의 call_id, 또는 상한 초과(가장 오래된 호출이 창을 벗어나는 시각) */
export type AgentCallReserveResult = { reserved: true; call_id: string } | { reserved: false; retry_at: string };

/**
 * 구현 가정(#85): 끝난 호출의 결과 (소요 시간·성공 여부·토큰 수). 원문·키는 담지 않음.
 * error_code는 실패한 에러 종류(예: AGENT_INPUT·AGENT_OUTPUT·AGENT_TIMEOUT·Error), 성공이면 null.
 * counted=false는 모델을 부르지 않은 것으로 확인된 호출(입력 거부, 모델 없이 끝난 성공) — 상한에 세지 않음
 */
export const AgentCallResult = z.object({
  duration_ms: z.number().int().min(0),
  ok: z.boolean(),
  error_code: z.string().max(100).nullable(),
  counted: z.boolean(),
  /** 토큰 사용량 (#202). 모델을 부르지 않았거나 응답이 없으면 null */
  usage: z
    .object({
      model: z.string().min(1),
      input_tokens: z.number().int().nonnegative(),
      output_tokens: z.number().int().nonnegative(),
      total_tokens: z.number().int().nonnegative(),
    })
    .nullable()
    .default(null),
});
export type AgentCallResult = z.input<typeof AgentCallResult>;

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

/** 구현 가정(#93): 연동한 캘린더의 바쁜 시간 구간. 재계획 때 가용시간에서 뺌 */
export const CalendarBusyInterval = z
  .object({ busy_id: Id, start: IsoDateTime, end: IsoDateTime, title: z.string().nullable().default(null), event_key: z.string().nullable().default(null) })
  .refine((w) => new Date(w.start) < new Date(w.end), "시작 시각이 종료 시각보다 빨라야 합니다");
export type CalendarBusyInterval = z.infer<typeof CalendarBusyInterval>;

/** 구현 가정(#145): 학생이 직접 입력한 날짜별 불가 구간. 재계획 때 스케줄러 manualUnavailable로 넘겨 가용시간에서 뺌 */
export const ManualUnavailable = z
  .object({ unavailable_id: Id, start: IsoDateTime, end: IsoDateTime })
  .refine((w) => new Date(w.start) < new Date(w.end), "시작 시각이 종료 시각보다 빨라야 합니다");
export type ManualUnavailable = z.infer<typeof ManualUnavailable>;

/**
 * 구현 가정: 요일별 공부 가능 시간 패턴 한 구간 (#92, 설계 정리 D1). 날짜로 펼치는 일은 스케줄러(weeklyWindows)가 함.
 * 요일은 한국 시각 0=일요일 ~ 6=토요일, 시각은 자정부터 분(종료 1440 = 그날 끝) — 스케줄러 WeeklyAvailability와 같은 표현.
 * 자정을 넘는 구간은 받지 않음 (API가 "~24:00"과 다음 요일 "00:00~"으로 나눠 받고, 스케줄러가 맞닿은 구간을 이어 씀).
 */
export const WeeklyAvailabilitySlot = z
  .object({
    weekday: z.number().int().min(0).max(6),
    start_minute: z.number().int().min(0).max(1439),
    end_minute: z.number().int().min(1).max(1440),
  })
  .refine((s) => s.start_minute < s.end_minute, "시작 시각이 종료 시각보다 빨라야 합니다");
export type WeeklyAvailabilitySlot = z.infer<typeof WeeklyAvailabilitySlot>;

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

// ───────────────────────── 재계획 이력 (#238, 사용자 테스트 분석용 · DB 전용) ─────────────────────────

/**
 * 재계획을 부른 경로. apps/web/lib/server/planning.ts의 서비스 함수가 replanLocked에 필수 인자로 넘김 (공통 계약 아님).
 * 구현 가정: 분석 때 묶어 볼 수 있게 경로별로 나눔 (예: 가용시간 = AVAILABILITY·WEEKLY_AVAILABILITY·MANUAL_UNAVAILABLE_*,
 *   캘린더 = CALENDAR_*, 시간표 = TIMETABLE_*, 과목 = COURSE_*).
 */
export const ReplanTrigger = z.enum([
  /** 최초 계획 (POST /api/plan, F04 블록 저장 직후) */
  "INITIAL_PLAN",
  /** 단건 수행률 (F07) */
  "PROGRESS",
  /** 하루 정리 (#88) */
  "DAILY_REVIEW",
  /** 날짜 구간 가용시간 교체 */
  "AVAILABILITY",
  /** 요일별 가용시간 교체 (#92) */
  "WEEKLY_AVAILABILITY",
  /** 날짜별 수동 불가 구간 추가·수정·삭제 (#145) */
  "MANUAL_UNAVAILABLE_ADD",
  "MANUAL_UNAVAILABLE_UPDATE",
  "MANUAL_UNAVAILABLE_DELETE",
  /** 캘린더 바쁜 시간 직접 교체 (#93) */
  "CALENDAR_BUSY",
  /** Google 캘린더 동기화(연결 직후 포함) · 연결 해제 (#210) */
  "CALENDAR_SYNC",
  "CALENDAR_DISCONNECT",
  /** 에브리타임 시간표 불러오기 · 연결 해제 (#209) */
  "TIMETABLE_IMPORT",
  "TIMETABLE_CLEAR",
  /** 과목 등록·수정·삭제 때문에 공용 가용시간이나 배정 기한이 바뀜 (#146, #264) */
  "COURSE_CREATE",
  "COURSE_UPDATE",
  "COURSE_DELETE",
  /** 수동 재계획 버튼 (POST /api/replan, #213·PR #219 — 고정 일정 지우기 #212 뒤에도 이 버튼으로 재계획) */
  "MANUAL",
  /** 핵심 충돌 해결안 선택 (#101) */
  "CORE_CONFLICT_CHOICE",
]);
export type ReplanTrigger = z.infer<typeof ReplanTrigger>;

/**
 * 재계획 결과 요약 (replan_event.summary JSON 한 행).
 * 구현 가정: 차이가 아니라 그 재계획이 새로 배정한 앞으로의 배정과 보류 후보 전체의 스냅숏 — 재계획은 앞으로의 배정을
 *   통째로 다시 만들기 때문에(replaceSchedule) 스냅숏이 곧 그 시점의 계획이고, 차이는 분석 때 이웃 행끼리 비교하면 나옴.
 *   배정 ID·split_index·메모·잔여율은 넣지 않음(배정 ID는 재계획마다 바뀜, 잔여율은 progress_record로 복원).
 *   크기: 블록은 최대 60분이라 시험 기간 계획 하나가 보통 수십~수백 건 → 한 행 수십 KB 이하.
 *   실행 중이라 보호한 배정·이미 지난 배정은 스케줄러 결과가 아니므로 넣지 않음.
 */
export const ReplanSummary = z.object({
  blocks: z.array(z.object({ task_id: Id, start: IsoDateTime, end: IsoDateTime })),
  holds: z.array(z.object({ task_id: Id, reason: HoldReason })),
  /** 이번 재계획의 핵심 충돌(#101): 두 과업과 적용한 선택(없으면 null) */
  core_conflict: z.object({ task_ids: z.tuple([Id, Id]), chosen_task_id: Id.nullable() }).nullable(),
});
export type ReplanSummary = z.infer<typeof ReplanSummary>;

export const ReplanEventRecord = z.object({
  event_id: Id,
  at: IsoDateTime,
  trigger: ReplanTrigger,
  summary: ReplanSummary,
});
export type ReplanEventRecord = z.infer<typeof ReplanEventRecord>;

// ───────────────────────── 핵심 충돌 선택 (F11·F09, #101) ─────────────────────────

/** 스케줄러가 계산한 실행 가능한 배정안 하나 (배정 + 보류). 저장 전 배정이라 block_id 없음 */
export const ConflictPlan = z.object({
  blocks: z.array(z.object({ task_id: Id, start: IsoDateTime, end: IsoDateTime, split_index: z.number().int().min(0) })),
  holds: z.array(z.object({ task_id: Id, reason: HoldReason })),
});
export type ConflictPlan = z.infer<typeof ConflictPlan>;

/**
 * 구현 가정(#101): 마지막 재계획의 핵심 충돌. task_ids·options는 스케줄러 순서 그대로 — [0] 기본안(지금 배정된 쪽 유지),
 * [1] 교환안. chosen_task_id는 저장된 선택을 적용했을 때 남긴 과업(아직 고르지 않았으면 null).
 */
export const CoreConflictRecord = z.object({
  conflict_id: Id,
  task_ids: z.tuple([Id, Id]),
  options: z.tuple([ConflictPlan, ConflictPlan]),
  chosen_task_id: Id.nullable(),
  computed_at: IsoDateTime,
});
export type CoreConflictRecord = z.infer<typeof CoreConflictRecord>;

/** 사용자가 고른 해결안: 두 과업 쌍(순서 무관)에서 남길 과업 */
export const CoreConflictChoice = z.object({ task_ids: z.tuple([Id, Id]), kept_task_id: Id, chosen_at: IsoDateTime });
export type CoreConflictChoice = z.infer<typeof CoreConflictChoice>;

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
  /**
   * 이 응답이 어느 시각별 배정에 대한 것인지 (선택, #88). 타이머 없이 낸 수행률도 배정에 연결해 하루 정리에서
   * 같은 배정을 다시 적용하지 않게 함. 세션에 배정이 있으면 그 값과 같아야 함(다르면 409). 생략하면 세션의 배정을 씀
   */
  block_id: Id.nullable().default(null),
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
  /** 이 응답이 가리키는 시각별 배정 (#88). 배정이 지워졌거나 task 단위 응답이면 null */
  block_id: Id.nullable(),
  progress_percent: z.number().int().min(0).max(100),
  remaining_before: RemainingPercent,
  remaining_after: RemainingPercent,
  note: z.string().nullable(),
  created_at: IsoDateTime,
});
export type ProgressRecord = z.infer<typeof ProgressRecord>;

/**
 * Task의 실제 완료 시각 (#96, 재계획 입력 completedTaskEnds의 근거).
 * 구현 가정(#96, 설계 정리 D2): 그 Task의 잔여율을 처음 0으로 만든 수행률 기록을 기준으로, 연결된 종료 세션의 ended_at →
 *   연결된 배정의 end_at(기록 시각보다 늦으면 기록 시각) → 기록의 created_at 순으로 고른다. 재계획 now는 쓰지 않음.
 *   기록·세션·지난 배정은 수정되지 않으므로 다시 조회해도 같은 값. 출처는 source.
 */
export const TaskCompletionSource = z.enum(["SESSION_END", "BLOCK_END", "RECORDED"]);
export const TaskCompletion = z.object({ task_id: Id, record_id: Id, completed_at: IsoDateTime, source: TaskCompletionSource });
export type TaskCompletion = z.infer<typeof TaskCompletion>;

/**
 * 예상시간 보정(F08, #185)용 실측 표본 하나 = 타이머로 공부하고 직접 낸 수행률 응답.
 * done_percent는 이번 응답으로 줄어든 블록 전체 대비 비율(remaining_before − remaining_after, %p),
 * active_seconds는 직전 응답 이후 그 Task의 종료 세션 학습시간 합(정지 제외).
 * 구현 가정(#185, #132 확정 전): 잔여율이 실제로 줄어든 응답만. 0% 응답·타이머 없이 낸 응답·하루 정리 응답은 표본이 아님.
 */
export const StudySpeedSample = z.object({
  task_id: Id,
  course_id: Id,
  activity: Activity,
  active_seconds: z.number().int().positive(),
  estimated_minutes: z.number().int().positive(),
  done_percent: z.number().positive().max(100),
  recorded_at: IsoDateTime,
});
export type StudySpeedSample = z.infer<typeof StudySpeedSample>;

// ───────────────────────── 하루 정리 (F07·§4.7, #88) ─────────────────────────

/**
 * 지난 배정(end ≤ now)의 기록 상태. 그 배정에 연결된(progress_record.block_id) 수행률 기록으로만 판정.
 *  - RECORDED: 수행률이 0보다 큰 기록이 하나라도 있음
 *  - CONFIRMED_ZERO: 기록이 있고 모두 0% — 사용자가 명시적으로 "안 했음"을 확인 (잔여율 유지, 완료 아님)
 *  - UNRECORDED: 연결된 기록 없음 = 결과 미확인 (확인된 미수행 아님, §4.7). 구현 가정: 자동 0%·잠금·알림 없음
 */
export const ReviewStatus = z.enum(["RECORDED", "CONFIRMED_ZERO", "UNRECORDED"]);
export type ReviewStatus = z.infer<typeof ReviewStatus>;

/** 구현 가정(#88): 한 번의 하루 정리로 보낼 수 있는 배정 수 상한 (하루 배정 수보다 충분히 큼, 과도한 트랜잭션 방지) */
export const REVIEW_ITEMS_MAX = 50;

export const ReviewItem = z.strictObject({
  block_id: Id,
  /** 그 배정에서 한 이번 수행률 — 현재 잔여분 기준 0~100 정수. 안 했으면 0 (잔여율 유지) */
  progress_percent: z.number().int().min(0).max(100),
  /** 비거나 생략하면 기존 메모 유지 (recordProgress 규칙) */
  note: z.string().max(2000).nullish().transform((v) => v ?? null),
});

/**
 * 하루 정리 요청 (POST /api/review). 지난 배정마다 명시적으로 이번 수행률을 응답(했으면 n%, 안 했으면 0%).
 * 구현 가정: request_id는 사용자별(같은 사용자 안에서만 유일, #82와 같은 원칙), 8~100자. 다른 키는 거부(400).
 */
export const ReviewInput = z
  .strictObject({
    request_id: z.string().min(8).max(100),
    items: z.array(ReviewItem).min(1, "정리할 배정을 하나 이상 보내세요").max(REVIEW_ITEMS_MAX),
  })
  .refine((v) => new Set(v.items.map((i) => i.block_id)).size === v.items.length, {
    message: "같은 배정(block_id)이 두 번 들어 있습니다",
    path: ["items"],
  });
export type ReviewInput = z.input<typeof ReviewInput>;
export type ParsedReviewInput = z.output<typeof ReviewInput>;

/**
 * 구현 가정(#209): 매주 반복되는 수업 시간 (에브리타임 시간표에서 읽음). 고정 일정이라 재계획 때 날짜로 펼쳐 가용시간에서 뺌.
 * 요일·분 표현은 WeeklyAvailabilitySlot과 같음 (0=일요일, 자정부터 분)
 */
export const ClassSlotInput = z
  .object({
    name: z.string().trim().min(1).max(200),
    place: z.string().trim().max(200).nullable().default(null),
    professor: z.string().trim().max(200).nullable().default(null),
    weekday: z.number().int().min(0).max(6),
    start_minute: z.number().int().min(0).max(1439),
    end_minute: z.number().int().min(1).max(1440),
  })
  .refine((s) => s.start_minute < s.end_minute, "수업 시작 시각이 종료 시각보다 빨라야 합니다");
export type ClassSlotInput = z.input<typeof ClassSlotInput>;
export const ClassSlot = z.object({ slot_id: Id }).and(ClassSlotInput);
export type ClassSlot = z.infer<typeof ClassSlot>;

/** 구현 가정(#209): 마지막으로 불러온 시간표 출처 (사용자당 하나) */
export const TimetableSource = z.object({
  provider: z.enum(["EVERYTIME"]),
  url: z.string().min(1),
  label: z.string().nullable(),
  imported_at: IsoDateTime,
});
export type TimetableSource = z.infer<typeof TimetableSource>;

/** 구현 가정(#210): Google 캘린더 연결 (토큰은 서버 안에서만 쓰고 화면에는 GoogleCalendarStatus만 돌려줌) */
export interface GoogleCalendarConnection {
  email: string | null;
  refresh_token: string;
  access_token: string | null;
  access_expires_at: string | null;
  connected_at: string;
  last_synced_at: string | null;
}

/** 구현 가정(#212): 학생이 지운 고정 일정. 수업 ref_key = slot_id|YYYY-MM-DD, 캘린더 ref_key = 이벤트 키(없으면 busy:<busy_id>) */
export const FixedEventExclusion = z.object({
  exclusion_id: Id,
  kind: z.enum(["CLASS", "CALENDAR"]),
  ref_key: z.string().min(1),
  title: z.string(),
  start: IsoDateTime,
  end: IsoDateTime,
});
export type FixedEventExclusion = z.infer<typeof FixedEventExclusion>;

/**
 * #228 기출로 지정한 문제 자료 (DB 전용 exam_set + 문제 자료 이름). 공통 계약이 아니다.
 * estimated_minutes: 학생이 적은(또는 기본) 풀이 예상 시간, 10분 단위
 */
export interface ExamSetRecord {
  problem_set_id: string;
  course_id: string;
  label: string;
  estimated_minutes: number;
}
