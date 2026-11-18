/**
 * SWAN 공통 확정 스키마 — 명세 §8 (Data 2·3·4·7번)
 *
 * ✅ 회의에서 기획안(명세 §8) 그대로 확정된 공통 계약입니다. 4개 파트가 공유합니다.
 *    - 필드 추가: 변경 사실을 팀에 공유하고 PR 제목에 [contract] (명세 §8.1)
 *    - 기존 필드의 의미·필수성 변경: 팀 합의 필요
 *    - 객체 사이 참조·중복 검증은 validate.ts
 *
 * - 2번  Course                    : 사용자 직접 작성 인풋 (§8.3.2)
 * - 3번  Chapter / StudyUnit       : 사용자 간접 작성 인풋 — 외부 AI의 실라버스·짭라버스 텍스트를 정규화 (§8.3.3)
 * - 4번  ProblemSet / QuestionItem : 사용자 간접 작성 인풋 — 외부 AI가 기보유 문제에서 추출한 태스크 리스트를 정규화 (§8.4)
 * - 7번  Task / TaskItem           : 태스크 블록 (§8.5). 날짜·시각 배정은 여기 포함되지 않음.
 *
 * U5: StudyUnit.priority_level / prior_studied / prior_studied_on 은 의도적으로 제외된 필드입니다. 복원하지 마세요.
 */
import { z } from "zod";

/** ID는 코드가 생성합니다. 표시 이름·번호를 ID로 쓰지 않습니다. */
export const Id = z.string().min(1);
export type Id = z.infer<typeof Id>;

/** YYYY-MM-DD (구현 가정: 날짜 표기는 원문 기술 초안을 따름) */
export const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD 형식이어야 합니다");

// ───────────────────────── 2번: Course ─────────────────────────
export const PriorityLevel = z.enum(["LOW", "NORMAL", "HIGH"]);
export type PriorityLevel = z.infer<typeof PriorityLevel>;

export const Course = z.object({
  course_id: Id,
  name: z.string().trim().min(1),
  exam_date: IsoDate,
  /** 사용자의 과목 우선순위. 출제확률 아님. 수치 가중치는 스케줄러 정책에서 별도 결정. */
  priority_level: PriorityLevel.default("NORMAL"),
});
export type Course = z.infer<typeof Course>;

/** 사용자가 직접 작성하는 입력 (course_id는 코드가 부여) */
export const CourseInput = Course.omit({ course_id: true });
export type CourseInput = z.input<typeof CourseInput>;

// ───────────────────── 3번: Chapter / StudyUnit ─────────────────────
export const Chapter = z.object({
  chapter_id: Id,
  course_id: Id,
  name: z.string().trim().min(1),
});
export type Chapter = z.infer<typeof Chapter>;

export const StudyUnit = z
  .object({
    unit_id: Id,
    chapter_id: Id,
    name: z.string().trim().min(1),
    display_order: z.number().int(),
  })
  .strict(); // U5 제외 필드가 섞여 들어오면 거부
export type StudyUnit = z.infer<typeof StudyUnit>;

// ─────────────────── 4번: ProblemSet / QuestionItem ───────────────────
export const ProblemSet = z.object({
  problem_set_id: Id,
  course_id: Id,
  /** 사용자가 알아보는 자료 라벨. 예: "2025년 기출" */
  label: z.string().trim().min(1),
  /** 외부 결과의 문제 범위 원문 보존. 예: "3-5", "3,5,8" */
  question_range_raw: z.string().min(1),
});
export type ProblemSet = z.infer<typeof ProblemSet>;

export const QuestionItem = z.object({
  question_id: Id,
  problem_set_id: Id,
  /** 문항 표시 번호 (내부 ID와 구별) */
  label: z.string().min(1),
  unit_ids: z.array(Id).min(1),
});
export type QuestionItem = z.infer<typeof QuestionItem>;

// ───────────────────────── 7번: Task / TaskItem ─────────────────────────
/** 세 번째 활동(REVIEW ↔ Takehome)의 최종 명칭은 미정 — 원문 enum 유지 */
export const Activity = z.enum(["LEARN", "RECALL", "REVIEW"]);
export type Activity = z.infer<typeof Activity>;

export const Tier = z.enum(["CORE", "EXTRA"]);
export type Tier = z.infer<typeof Tier>;

export const ScopeRef = z.object({
  kind: z.enum(["UNIT", "QUESTION"]),
  id: Id,
});
export type ScopeRef = z.infer<typeof ScopeRef>;

export const TaskItem = z.object({
  item_id: Id,
  task_id: Id,
  scope_ref: ScopeRef,
  order: z.number().int(),
});
export type TaskItem = z.infer<typeof TaskItem>;

/** 블록 잔여율: 0~100. 초기 100, 0이면 완료 (U4) */
export const RemainingPercent = z.number().min(0).max(100);

export const Task = z.object({
  task_id: Id,
  series_id: Id,
  course_id: Id,
  activity: Activity,
  /** 해당 범위의 차수(회독). 실행 분할 수와 다름 */
  round_no: z.number().int().min(1),
  tier: Tier,
  /** 인출 전 학습해야 하는 범위. 서비스의 실제 학습 완료 기록으로 확인 */
  required_unit_ids: z.array(Id),
  review_anchor_task_id: Id.nullable().default(null),
  remaining_percent: RemainingPercent.default(100),
  /** 블록에 귀속되는 잔여 학습 메모. 재배정·보류·복귀 시에도 유지 */
  resume_note: z.string().nullable().default(null),
  items: z.array(TaskItem).min(1),
});
export type Task = z.infer<typeof Task>;
