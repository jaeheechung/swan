import type { Repository } from "@swan/db";

type HistoryReader = Pick<Repository, "listStudyHistory">;
type History = Awaited<ReturnType<HistoryReader["listStudyHistory"]>>;
const HOUR = 3_600_000;

/**
 * 구현 가정: 마지막 타이머 이벤트가 이보다 오래된 세션은 방치로 봄 (#70). 재계획의 실행 중 보호(planning.ts activeSessionProtection)와
 * 직전 학습 이력(#235)이 같은 기준을 써야, 방치된 세션이 보호는 안 되면서 "공부 중"으로 남아 배정을 막는 일이 없음.
 */
export const STALE_SESSION_MINUTES = 180;

/** 같은 시각을 한 번만 센다. 겹친 추정 배정보다 타이머가 우선하며, 동시에 켠 두 타이머는 최근 시작 구간을 따른다. */
function studyIntervals(history: History, now: number) {
  history.sort((a, b) => Number(b.measured) - Number(a.measured) || b.start - a.start || a.course_id.localeCompare(b.course_id));
  const edges = [...new Set(history.flatMap((b) => [b.start, Math.min(now, b.end)]))].sort((a, b) => a - b);
  const result: { course_id: string; start: number; end: number }[] = [];
  for (let i = 1; i < edges.length; i++) {
    const start = edges[i - 1]!, end = edges[i]!;
    const block = history.find((b) => b.start <= start && end <= b.end);
    if (!block) continue;
    const last = result.at(-1);
    if (last?.course_id === block.course_id && last.end === start) last.end = end;
    else result.push({ course_id: block.course_id, start, end });
  }
  return result.map((b) => ({ course_id: b.course_id, start: new Date(b.start).toISOString(), end: new Date(b.end).toISOString() }));
}

/** 자정과 06시 양쪽을 모두 넘겨, 바로 전 60분 이상의 공백까지만 연속 학습 이력을 읽는다. */
export async function recentStudyHistory(repo: HistoryReader, ownerId: string, now: Date) {
  const at = now.getTime();
  for (let lookback = 4 * HOUR; ; lookback *= 2) {
    const from = at - lookback;
    const history = await repo.listStudyHistory(ownerId, new Date(from), now, { staleBefore: new Date(at - STALE_SESSION_MINUTES * 60_000) });
    const recent: History = [];
    let edge = at;
    for (const b of history.sort((a, b) => b.end - a.end)) {
      if (edge - b.end >= HOUR) break;
      recent.push(b);
      edge = Math.min(edge, b.start);
    }
    // 조회 범위보다 먼저 시작한 구간도 있으므로 필요한 경우에만 더 거슬러 올라간다.
    if (edge - from >= HOUR) return studyIntervals(recent, at);
  }
}
