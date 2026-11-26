import { describe, expect, it, vi } from "vitest";
import { recentStudyHistory } from "./study-history";

const at = (hours: string) => Date.parse(`2026-12-01T${hours}:00+09:00`);
const row = (course_id: string, start: string, end: string, measured: boolean) => ({ course_id, start: at(start), end: at(end), measured });

describe("재계획 시 남겨 둘 직전 학습 이력", () => {
  it("06시를 건너고 실제 타이머가 다른 과목 배정과 겹쳐도 시간은 한 번만 센다", async () => {
    const listStudyHistory = vi.fn().mockResolvedValue([
      row("chem", "04:15", "05:15", false),
      row("math", "05:05", "05:25", true),
      row("math", "05:35", "06:05", true),
    ]);
    const result = await recentStudyHistory({ listStudyHistory }, "owner", new Date(at("06:15")));
    expect(result.map((b) => [b.course_id, Date.parse(b.start), Date.parse(b.end)])).toEqual([
      ["chem", at("04:15"), at("05:05")],
      ["math", at("05:05"), at("05:25")],
      ["math", at("05:35"), at("06:05")],
    ]);
    expect(listStudyHistory).toHaveBeenCalledTimes(1);
  });

  it("60분 전 끝난 과거 기록은 제거하고 59분 전 기록은 보존한다", async () => {
    const listStudyHistory = vi.fn().mockResolvedValue([row("math", "04:30", "05:00", true)]);
    expect(await recentStudyHistory({ listStudyHistory }, "owner", new Date(at("06:00")))).toEqual([]);
    expect(await recentStudyHistory({ listStudyHistory }, "owner", new Date(at("05:59")))).toHaveLength(1);
  });

  it("첫 조회보다 긴 연속 학습이 있으면 직전 휴식까지 더 읽는다", async () => {
    const listStudyHistory = vi.fn().mockResolvedValueOnce([row("math", "01:50", "06:05", true)])
      .mockResolvedValueOnce([row("math", "01:00", "01:40", false), row("math", "01:50", "06:05", true)]);
    expect(await recentStudyHistory({ listStudyHistory }, "owner", new Date(at("06:10")))).toHaveLength(2);
    expect(listStudyHistory).toHaveBeenCalledTimes(2);
  });
});
