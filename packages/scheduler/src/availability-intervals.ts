/** 밀리초 기준의 반열린 구간 [start, end). */
export interface TimeWindow {
  start: number;
  end: number;
}

function orderedWindows(windows: TimeWindow[]): TimeWindow[] {
  return windows.filter((w) => w.start < w.end).sort((a, b) => a.start - b.start);
}

/** 겹치는 가용시간은 한 번만 쓰고, busy와 겹치는 부분만 잘라 낸다. */
export function subtractBusyWindows(available: TimeWindow[], busy: TimeWindow[]): TimeWindow[] {
  const cuts = orderedWindows(busy);
  const free: TimeWindow[] = [];
  let cutIndex = 0;
  let previousEnd = -Infinity;
  for (const window of orderedWindows(available)) {
    let start = Math.max(previousEnd, window.start);
    previousEnd = Math.max(previousEnd, window.end);
    while (start < window.end && cutIndex < cuts.length) {
      const cut = cuts[cutIndex]!;
      if (cut.start >= window.end) break;
      if (start < cut.start) free.push({ start, end: cut.start });
      start = Math.max(start, cut.end);
      if (cut.end > window.end) break; // 같은 busy가 다음 가용 구간도 덮을 수 있다.
      cutIndex++;
    }
    if (start < window.end) free.push({ start, end: window.end });
  }
  return free;
}
