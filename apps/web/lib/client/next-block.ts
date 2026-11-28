import { studyDayKey } from "@swan/scheduler/study-day";

type Slot = { block_id: string; task_id: string; start: string; end: string };

/**
 * 학습을 끝내고 기록한 뒤 넘어갈 다음 배정 (수행 화면 → 다음 수행 화면).
 * 재계획한 새 일정에서 찾음 — 기록하면 남은 분량이 다시 놓여 순서·block_id가 바뀔 수 있음.
 * - 지금 학습일(오전 6시 기준) 안에서, 아직 끝나지 않은 배정 중 가장 먼저 시작하는 것
 * - 방금 한 과업의 배정은 건너뜀 (남은 분량이 바로 뒤에 다시 놓여도 다른 공부로 넘어감)
 * - 없으면 null → 하루 마무리로
 * 구현 가정: 이미 시작 시각이 지난(진행 중인) 배정도 다음 후보에 넣음 — 늦게 끝냈으면 지금 할 블록이 그것이므로
 */
export function nextBlockAfter<T extends Slot>(blocks: T[], doneTaskId: string, now: string): T | null {
  const nowMs = Date.parse(now);
  const today = studyDayKey(now);
  return (
    blocks
      .filter((b) => b.task_id !== doneTaskId && Date.parse(b.end) > nowMs && studyDayKey(b.start) === today)
      .sort((a, b) => Date.parse(a.start) - Date.parse(b.start))[0] ?? null
  );
}
