import { describe, expect, it } from "vitest";
import { formatDday, formatStudyRange, formatStudyTime, kstDateKey } from "./format";
import { groupStudyDays, nextScheduleChange } from "./study-days";

const at = (date: string, time: string) => `${date}T${time}:00+09:00`;
const first = "2026-12-31", second = "2027-01-01";

describe("오전 6시 기준 학습일", () => {
  it("자정부터 05:59까지는 앞 학습일에 묶고, 새해 시험 D-day는 달력 날짜로 센다", () => {
    const midnight = { start: at(second, "00:00"), end: at(second, "00:30") };
    const early = { start: at(second, "05:59"), end: at(second, "06:00") };
    const morning = { start: at(second, "06:00"), end: at(second, "06:10") };
    const days = groupStudyDays([midnight, early, morning]);
    expect(days.get(first)).toMatchObject({ starts: [midnight, early], minutes: 31 });
    expect(days.get(second)).toMatchObject({ starts: [morning], minutes: 10 });
    expect(formatStudyTime(early.start, first)).toBe("다음 날 05:59");
    expect(formatStudyTime(morning.start, second)).toBe("06:00");
    expect(formatStudyRange(at(first, "23:50"), at(second, "00:30"), first)).toBe("23:50–다음 날 00:30");
    expect(formatStudyRange(at(second, "00:00"), at(second, "00:30"), first)).toBe("다음 날 00:00–00:30");
    expect(formatDday(kstDateKey(early.start), second)).toBe("D-day");
  });

  it("6시를 걸친 배정은 시작일에 한 번 정리하고 두 학습일 시간표에 10분·20분으로 나눈다", () => {
    const block = { block_id: "one", start: at(second, "05:50"), end: at(second, "06:20") };
    const days = groupStudyDays([block]);
    expect(days.get(first)).toMatchObject({ starts: [block], minutes: 10 });
    expect(days.get(second)).toMatchObject({ starts: [], minutes: 20 });
    const before = days.get(first)!.segments[0]!, after = days.get(second)!.segments[0]!;
    expect(before.block).toBe(after.block);
    expect(before.end).toBe(after.start);
    expect(after.start).toBe(new Date(at(second, "06:00")).toISOString());
  });

  it("열린 스케줄은 자정, 오전 6시, 블록이 시작·종료되는 순간에 갱신한다", () => {
    const block = { start: at(second, "05:45"), end: at(second, "05:55") };
    const next = (now: string) => nextScheduleChange(now, [block]);
    expect(next(at(first, "23:59"))).toBe(Date.parse(at(second, "00:00")));
    expect(next(at(second, "00:00"))).toBe(Date.parse(block.start));
    expect(next(block.start)).toBe(Date.parse(block.end));
    expect(next(block.end)).toBe(Date.parse(at(second, "06:00")));
  });
});
