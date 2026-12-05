/**
 * 재계획 입력을 만드는 순수 계산 (DB·LLM 없음)
 *
 * - 잔여 예상시간 (선형 비례 × 과목·활동별 실측 속도, F08 #185)
 * - 실제 학습 완료가 확인된 단원 (선행학습 판단) · Task별 실제 완료 시각 (복습 간격, #96)
 */
import type { Activity, Task } from "@swan/contracts";

/**
 * 잔여 예상시간(분) = 초기 예상시간 × 잔여율 × 속도(speed, F08 #185).
 * 구현 가정: 잔여 예상시간은 초기 예상시간에 선형 비례 (§10.1 예: 60분 × 30% = 18분). 속도 기본 1(보정 없음).
 * 잔여가 조금이라도 있으면 최소 1분, 잔여 0(완료)이면 0. 10분 단위 올림은 스케줄러가 함.
 */
export function remainingEstimate(estimatedMinutes: number, remainingPercent: number, speed = 1): number {
  if (remainingPercent <= 0) return 0;
  // 부동소수 오차(예: 60 × 0.3 = 18.000000000000004)로 1분 더 올라가지 않게 아주 작은 값을 빼고 올림
  return Math.max(1, Math.ceil((estimatedMinutes * remainingPercent * speed) / 100 - 1e-9));
}

/**
 * 예상시간 보정 규칙 (F08, #185). 구현 가정: #132 발의자 제안 ②의 초안 값 — 팀 확정 전.
 * - SAMPLE_COUNT: 같은 과목·활동의 최근 표본 수 (중앙값)
 * - MIN·MAX: 속도 제한 범위 (중앙값을 이 범위로 묶음)
 * - MIN_ACTIVE_MINUTES: 실제 공부 시간이 이보다 짧은 표본은 뺌 — 다른 곳에서 공부하고 타이머를 몇 초만 켠 뒤 100% 응답한 경우 (리뷰 #195)
 * - OUTLIER_MIN·OUTLIER_MAX: 표본 하나의 속도가 이 범위 밖이면 믿기 어려운 기록으로 보고 뺌(묶지 않음) — 타이머를 켜 둔 채 잊은 경우 등.
 *   표본이 하나뿐이어도 이상값 하나가 과목 전체를 0.5배·2배로 만들지 않게 함
 * 구현 가정: 5분, 0.25~4배는 #132 확정 전 값.
 */
export const SPEED_CALIBRATION = Object.freeze({ SAMPLE_COUNT: 3, MIN: 0.5, MAX: 2, MIN_ACTIVE_MINUTES: 5, OUTLIER_MIN: 0.25, OUTLIER_MAX: 4 });

/** 실측 표본 (저장소 listStudySpeedSamples와 같은 모양) */
export interface SpeedSample {
  course_id: string;
  activity: Activity;
  /** 종료된 세션의 실제 학습시간(초, 정지 제외) */
  active_seconds: number;
  /** 그 블록 전체(잔여 100%)의 초기 예상시간(분) */
  estimated_minutes: number;
  /** 이번 응답으로 줄어든 블록 전체 대비 비율(%p) = remaining_before − remaining_after */
  done_percent: number;
  recorded_at: string;
}

export const speedKey = (courseId: string, activity: Activity) => `${courseId}\u0000${activity}`;

/**
 * 과목·활동별 속도 (F08, #185). 키는 speedKey(course_id, activity), 값은 예상 대비 실제 시간 배수.
 * - 한 표본의 속도 = 실제 공부 시간 ÷ (예상시간 × 이번에 줄어든 비율). 예: 60분 학습을 43분에 100% → 43/60 ≈ 0.72
 * - 실제 시간이 MIN_ACTIVE_MINUTES 미만이거나 속도가 OUTLIER_MIN~OUTLIER_MAX 밖인 표본은 먼저 뺌
 * - 남은 표본 중 같은 과목·활동의 최근(recorded_at) SAMPLE_COUNT개 중앙값(짝수 개면 가운데 둘의 평균), MIN~MAX로 제한
 * - 표본이 없는 과목·활동은 키가 없음 → 보정하지 않음(속도 1)
 * 구현 가정: "이번 수행률"은 수행률(남은 것 대비 %)이 아니라 블록 전체 대비 줄어든 비율로 계산 — 잔여 30%에서 50% 수행이면
 *   블록의 15%를 한 것이므로 예상 60분 × 15% = 9분과 비교. 0% 응답은 줄어든 비율이 0이라 표본이 아님(저장소가 거름).
 * 구현 가정: 과목과 활동(학습·기출·복습)을 따로 봄 — 같은 과목이라도 학습과 복습의 속도는 다름 (#132 확정 전).
 */
export function studySpeedFactors(samples: SpeedSample[]): Map<string, number> {
  const C = SPEED_CALIBRATION;
  const groups = new Map<string, { ratio: number; at: number }[]>();
  for (const s of samples) {
    if (s.active_seconds < C.MIN_ACTIVE_MINUTES * 60 || s.estimated_minutes <= 0 || s.done_percent <= 0) continue;
    const ratio = s.active_seconds / 60 / ((s.estimated_minutes * s.done_percent) / 100);
    if (ratio < C.OUTLIER_MIN || ratio > C.OUTLIER_MAX) continue;
    const key = speedKey(s.course_id, s.activity);
    groups.set(key, [...(groups.get(key) ?? []), { ratio, at: Date.parse(s.recorded_at) }]);
  }
  const out = new Map<string, number>();
  for (const [key, list] of groups) {
    const ratios = [...list].sort((a, b) => b.at - a.at).slice(0, C.SAMPLE_COUNT).map((x) => x.ratio).sort((a, b) => a - b);
    const mid = Math.floor(ratios.length / 2);
    const median = ratios.length % 2 ? ratios[mid]! : (ratios[mid - 1]! + ratios[mid]!) / 2;
    out.set(key, Math.min(C.MAX, Math.max(C.MIN, median)));
  }
  return out;
}

/**
 * 과업 하나의 남은 예상시간(분) — 처음 예상시간 × 잔여율 × 그 과목·활동의 실측 속도(F08, #185, 표본이 없으면 1).
 * 재계획 입력(loadReplanInput)과 수행 화면(getTaskDetail, #279)이 같은 값을 쓰도록 이 함수 하나로 계산함.
 */
export function taskRemainingEstimate(
  task: Pick<Task, "course_id" | "activity" | "remaining_percent">,
  estimatedMinutes: number,
  speeds: Map<string, number>,
): number {
  return remainingEstimate(estimatedMinutes, task.remaining_percent, speeds.get(speedKey(task.course_id, task.activity)) ?? 1);
}

/**
 * 단원마다 "그 단원의 학습"으로 보는 LEARN 블록 (completedUnitIds, #96 인계 메모).
 *
 * - 한 단원의 첫 학습이 여러 블록으로 나뉠 수 있음(A1·A2, 서로 다른 series의 1회차) → 그 단원의 UNIT 범위를 가진
 *   LEARN 중 가장 낮은 회차(round_no)를 모두 봄. 2회독 이상은 다시 읽기라 선행학습 완료 판단에서 뺌.
 */
function learnBasisByUnit(tasks: Task[]): Map<string, Task[]> {
  const all = new Map<string, Task[]>();
  for (const t of tasks) {
    if (t.activity !== "LEARN") continue;
    for (const item of t.items) {
      if (item.scope_ref.kind !== "UNIT") continue;
      const list = all.get(item.scope_ref.id) ?? [];
      if (!list.includes(t)) list.push(t);
      all.set(item.scope_ref.id, list);
    }
  }
  const out = new Map<string, Task[]>();
  for (const [unitId, list] of all) {
    const firstRound = Math.min(...list.map((t) => t.round_no));
    out.set(unitId, list.filter((t) => t.round_no === firstRound));
  }
  return out;
}

/**
 * 실제 학습 완료가 확인된 단원 = 그 단원의 학습 블록(learnBasisByUnit)이 모두 잔여율 0.
 * A1 100%·A2 70%처럼 첫 학습의 한 조각만 끝냈으면 미완료 (#96 인계 메모). 0% 응답·부분 수행·복습은 완료가 아님.
 */
export function completedUnitIds(tasks: Task[]): string[] {
  const ids: string[] = [];
  for (const [unitId, basis] of learnBasisByUnit(tasks)) {
    if (basis.every((t) => t.remaining_percent === 0)) ids.push(unitId);
  }
  return ids;
}

/**
 * Task별 실제 완료 시각 (#96, 재계획 입력 completedTaskEnds). task_id → ISO 8601.
 * completions는 저장소 listTaskCompletions 결과 (종료 세션 → 연결 배정 종료 → 기록 시각 순으로 고른 시각).
 *
 * 구현 가정(#96, 설계 정리 D2): 완료 시각은 task 단위 하나로만 넘긴다. 단원 완료 시각이 필요하면 스케줄러가
 *   복습의 기준 과업(review_anchor_task_id)·학습 조각에서 유도한다 (단원 단위 입력을 따로 두지 않음).
 * - 지금 잔여율 0인 Task만 담는다. 학습·인출·복습 모두 (2차 복습 목표일은 1차 복습의 완료 시각에서 계산).
 * - 잔여 0인데 완료 기록이 없으면(정상 경로에서는 없음) 키를 만들지 않음 — now 등으로 시각을 지어내지 않음.
 */
export function completedTaskEnds(tasks: Task[], completions: { task_id: string; completed_at: string }[]): Record<string, string> {
  const done = new Set(tasks.filter((t) => t.remaining_percent === 0).map((t) => t.task_id));
  const out: Record<string, string> = {};
  for (const c of completions) if (done.has(c.task_id)) out[c.task_id] = c.completed_at;
  return out;
}
