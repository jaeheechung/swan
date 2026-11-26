import { describe, expect, it } from "vitest";
import { Course, Task } from "@swan/contracts";
import { schedule, type AvailabilityWindow } from "./index";

const course = (id: string, date: string) => Course.parse({ course_id: id, name: id, exam_date: date });
const courses = [course("finance", "2026-12-14"), course("ai", "2026-12-14"), course("calc", "2026-12-16")];
const task = (id: string) => Task.parse({
  task_id: id, series_id: id, course_id: id, activity: "LEARN", round_no: 1, tier: "CORE",
  required_unit_ids: [],
  items: [{ item_id: id, task_id: id, scope_ref: { kind: "UNIT", id }, order: 0 }],
});
const kst = (day: number, time: string) => `2026-12-${day}T${time}:00+09:00`;
const iso = (s: string) => new Date(s).toISOString();
const window = (start: string, end: string) => ({ start, end });
const fullDay = [window(kst(14, "00:00"), kst(14, "22:00"))];

function plan(windows: AvailabilityWindow[], ends?: Record<string, string>, ids = ["calc"], now = kst(13, "00:00")) {
  return schedule({
    now, courses, tasks: ids.map(task), windows, examEndByCourseId: ends,
    completedUnitIds: [], estimatedMinutes: Object.fromEntries(ids.map((id) => [id, 20])),
  });
}

describe("시험 당일 공용 가용시간", () => {
  it("같은 날 시험 전과 시험 사이를 모두 비우고 마지막 종료 시각부터 다음 과목을 배정한다", () => {
    const ends = { ai: kst(14, "15:15"), finance: kst(14, "11:15") };
    const initial = plan(fullDay, ends, ["finance", "ai", "calc"]);
    expect(initial.blocks.map((b) => [b.task_id, b.start])).toEqual([["calc", iso(ends.ai)]]);
    expect(initial.unplaced.map((t) => t.task_id).sort()).toEqual(["ai", "finance"]);
    const later = plan(fullDay, { ...ends, finance: kst(14, "16:30") }, ["calc"], kst(14, "12:00"));
    expect(later.blocks[0]?.start).toBe(iso(kst(14, "16:30")));
  });

  it("자정을 통과한 구간에서는 자정 전까지 배정하고 잔여량은 시험 종료 이후로 옮긴다", () => {
    const result = plan(
      [window(kst(13, "23:50"), kst(14, "12:00"))],
      { finance: kst(14, "11:15") },
    );
    expect(result.blocks.map((b) => b.start)).toEqual([iso(kst(13, "23:50")), iso(kst(14, "11:15"))]);
    expect(result.blocks[0]?.end).toBe(iso(kst(14, "00:00")));
  });

  it("끝난 시험 과목은 이른 아침 시험이어도 다시 배정되지 않는다", () => {
    const result = plan(fullDay, { finance: kst(14, "07:00") }, ["finance", "calc"]);
    expect(result.blocks.map((b) => [b.task_id, b.start])).toEqual([["calc", iso(kst(14, "07:00"))]]);
    expect(result.unplaced).toEqual([{ task_id: "finance", reason: "NO_CAPACITY" }]);
  });

  it("종료 직후의 다른 일정도 보호하며, 종료 시각까지만 가능하면 배정하지 않는다", () => {
    const ends = { ai: "2026-12-14T06:15:00Z" };
    const morning = window(kst(14, "09:00"), kst(14, "15:15"));
    expect(plan([morning], ends).blocks).toEqual([]);
    expect(plan([morning, window(kst(14, "17:00"), kst(14, "19:00"))], ends).blocks[0]?.start)
      .toBe(iso(kst(14, "17:00")));
  });

  it("시험일만 있는 기존 데이터에는 공용 종료 시각을 임의로 만들지 않는다", () => {
    expect(plan(fullDay).blocks[0]?.start).toBe(iso(kst(14, "00:00")));
  });

  it("시간대가 없는 종료 시각이나 시험일보다 앞선 종료 시각은 거부한다", () => {
    expect(() => plan(fullDay, { ai: "2026-12-14T15:00:00" })).toThrow(RangeError);
    expect(() => plan(fullDay, { ai: kst(13, "22:00") })).toThrow(RangeError);
  });
});
