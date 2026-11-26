import { Course, Task } from "@swan/contracts";
import { describe, expect, it } from "vitest";
import { schedule } from "./index";

const course = Course.parse({ course_id: "c", name: "수학", exam_date: "2026-12-10" });
const at = (time: string) => `2026-12-01T${time}:00.000Z`;
const window = (start: string, end: string) => ({ start: at(start), end: at(end) });

function plan(estimates: number[], windows: ReturnType<typeof window>[]) {
  const tasks = estimates.map((_, i) => Task.parse({
    task_id: `t${i}`, series_id: `s${i}`, course_id: "c", activity: "LEARN", round_no: 1, tier: "CORE",
    required_unit_ids: [], items: [{ item_id: `i${i}`, task_id: `t${i}`, scope_ref: { kind: "UNIT", id: `u${i}` }, order: 0 }],
  }));
  return schedule({
    now: at("09:00"), courses: [course], tasks, completedUnitIds: [], windows,
    estimatedMinutes: Object.fromEntries(tasks.map((t, i) => [t.task_id, estimates[i]!])),
  });
}

describe("누적 60분 학습 후 이어서 공부할 때 10분 휴식", () => {
  // 이 입력들의 배정 길이는 각각 10, 30, 60, 90분이다.
  const ten = 9, thirty = 27, sixty = 54, ninety = 81;

  it("두 과업으로 30분씩 채우면 다음 과업 앞에만 휴식을 둔다", () => {
    const result = plan([thirty, thirty, ten], [window("09:00", "10:20")]);
    expect(result.unplaced).toEqual([]);
    expect(result.blocks.map(({ start, end }) => ({ start, end }))).toEqual([
      window("09:00", "09:30"), window("09:30", "10:00"), window("10:10", "10:20"),
    ]);
    expect(plan([thirty, thirty], [window("09:00", "10:00")]).unplaced).toEqual([]);
  });

  it.each(["10:03", "10:10", "10:20"])("다음 창이 %s에 시작하면 이미 확보된 휴식을 중복하지 않는다", (start) => {
    const result = plan([sixty, thirty], [window("09:00", "10:00"), window(start, "11:00")]);
    expect(result.blocks[1]?.start).toBe(at(start === "10:20" ? "10:20" : "10:10"));
  });

  it("10분이 안 되는 공백은 누적 학습을 초기화하지 않고 한 과업도 연속 60분에서 나눈다", () => {
    const result = plan([ninety], [window("09:00", "09:30"), window("09:35", "11:00")]);
    expect(result.blocks).toEqual([
      { task_id: "t0", ...window("09:00", "09:30"), split_index: 0 },
      { task_id: "t0", ...window("09:35", "10:05"), split_index: 1 },
      { task_id: "t0", ...window("10:15", "10:45"), split_index: 2 },
    ]);
  });

  it("60분을 채우기 전에도 10분을 쉬면 새로 누적한다", () => {
    const result = plan([thirty, sixty], [window("09:00", "09:30"), window("09:40", "10:40")]);
    expect(result.blocks[1]).toMatchObject(window("09:40", "10:40"));
  });

  it("배치할 수 없는 과업을 시험한 뒤에는 그 조각과 휴식이 다음 과업 시간을 차지하지 않는다", () => {
    const result = plan([thirty, ninety, thirty], [window("09:00", "10:20")]);
    expect(result.unplaced).toEqual([{ task_id: "t1", reason: "NO_CAPACITY" }]);
    expect(result.blocks[1]).toMatchObject({ task_id: "t2", ...window("09:30", "10:00") });
  });
});
