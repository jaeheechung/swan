import { studyDayKey, studyDayStartMs } from "@swan/scheduler/study-day";

type Range = { start: string; end: string };
type StudyDay<T> = {
  /** 배정 수·수행 결과는 시작한 학습일에 한 번만 센다. */
  starts: T[];
  /** 시간표와 배정 시간 합계에는 이 학습일에 실제로 겹치는 구간을 쓴다. */
  segments: { block: T; start: string; end: string }[];
  minutes: number;
};

export function groupStudyDays<T extends Range>(blocks: T[]) {
  const days = new Map<string, StudyDay<T>>();
  for (const block of blocks) {
    const start = Date.parse(block.start);
    const end = Date.parse(block.end);
    for (let from = start; from < end;) {
      const key = studyDayKey(from);
      const to = Math.min(end, studyDayStartMs(key) + 86_400_000);
      let day = days.get(key);
      if (!day) {
        day = { starts: [], segments: [], minutes: 0 };
        days.set(key, day);
      }
      if (from === start) day.starts.push(block);
      day.segments.push({ block, start: new Date(from).toISOString(), end: new Date(to).toISOString() });
      day.minutes += (to - from) / 60_000;
      from = to;
    }
  }
  return days;
}

/** 날짜·블록 상태 중 처음 바뀌는 순간에 새 스케줄을 조회한다. */
export function nextScheduleChange(now: string, blocks: Range[]) {
  const at = Date.parse(now);
  const dayEnd = studyDayStartMs(studyDayKey(at)) + 86_400_000;
  const midnight = dayEnd - 6 * 3_600_000;
  let next = midnight > at ? midnight : dayEnd;
  for (const block of blocks) {
    const start = Date.parse(block.start);
    const end = Date.parse(block.end);
    if (start > at) next = Math.min(next, start);
    if (end > at) next = Math.min(next, end);
  }
  return next;
}
