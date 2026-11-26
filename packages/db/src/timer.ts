/**
 * 타이머 규칙 (F06) — 코드
 *
 * - 일시정지한 시간은 공부 시간에서 제외 (§4.4)
 * - 종료는 세션의 종료이며 과업 100% 완료가 아님 (수행률은 별도 응답)
 * - 실제시간을 중복 합산하지 않음 (§9-3): 진행 구간(START/RESUME → PAUSE/END)의 합만 셈
 *
 * 구현 가정: 60분 확인 알림·추가시간 표시는 화면 기능이며, 기록상으로는 진행 구간이 이어지는 것으로 취급
 *           (추가시간도 실제 학습시간에 포함). 응답 대기·오프라인 시간 처리는 미정(§11).
 */
import type { SessionStatus, TimerEvent, TimerEventType } from "./types";

export class InvalidTimerTransitionError extends Error {}

const TRANSITIONS: Record<SessionStatus, Partial<Record<TimerEventType, SessionStatus>>> = {
  RUNNING: { PAUSE: "PAUSED", END: "ENDED" },
  PAUSED: { RESUME: "RUNNING", END: "ENDED" },
  ENDED: {},
};

/** 현재 상태에서 이벤트를 적용한 다음 상태. 허용되지 않으면 에러 */
export function nextStatus(current: SessionStatus, event: TimerEventType): SessionStatus {
  const next = TRANSITIONS[current][event];
  if (!next) throw new InvalidTimerTransitionError(`${current} 상태에서 ${event}를 할 수 없습니다`);
  return next;
}

/**
 * 진행 구간(밀리초). 아직 진행 중이면 `now`까지 셉니다.
 * 이벤트는 시간순이어야 하며, 시간이 거꾸로 가면 에러입니다.
 */
export function activeStudyIntervals(events: TimerEvent[], now?: string) {
  const intervals: { start: number; end: number }[] = [];
  let runningSince: number | null = null;
  let last = -Infinity;
  for (const e of events) {
    const t = new Date(e.at).getTime();
    if (t < last) throw new InvalidTimerTransitionError("타이머 이벤트 시각이 거꾸로 갑니다");
    last = t;
    if (e.type === "START" || e.type === "RESUME") {
      runningSince ??= t;
    } else if (runningSince !== null) {
      intervals.push({ start: runningSince, end: t });
      runningSince = null;
    }
  }
  if (runningSince !== null && now && Date.parse(now) > runningSince) intervals.push({ start: runningSince, end: Date.parse(now) });
  return intervals;
}

export function computeActiveSeconds(events: TimerEvent[], now?: string): number {
  const ms = activeStudyIntervals(events, now).reduce((sum, b) => sum + b.end - b.start, 0);
  return Math.floor(ms / 1000);
}
