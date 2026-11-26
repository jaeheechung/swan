import { Course, Task } from "@swan/contracts";
import { describe, expect, it } from "vitest";
import { schedule, type ScheduleInput, type SchedulePlan } from "./index";

const at = (day: number, time: string) => new Date(`2026-12-${String(day).padStart(2, "0")}T${time}:00+09:00`).toISOString();
const window = (day: number, start: string, end: string) => ({ start: at(day, start), end: at(day, end) });
const courses = ["A", "B"].map(id => Course.parse({ course_id: id, name: id, exam_date: "2026-12-10" }));
function task(id: string, activity: Task["activity"] = "LEARN", unit = id) {
  return Task.parse({ task_id: id, course_id: id[0], series_id: unit, activity, tier: "CORE", round_no: 1,
    items: [{ item_id: id, task_id: id, order: 0, scope_ref: { kind: "UNIT", id: unit } }], required_unit_ids: [] });
}
function plan(minutes: Record<string, number>, windows: ScheduleInput["windows"], overrides: Partial<ScheduleInput> = {}) {
  return schedule({ now: at(1, "00:00"), courses, tasks: Object.keys(minutes).map(id => task(id)),
    estimatedMinutes: minutes, windows, completedUnitIds: [], ...overrides });
}
function verify(plan: SchedulePlan) {
  let last = -Infinity, course = "", study = 0, courseStudy = 0;
  const returnAt = new Map<string, number>();
  for (const block of plan.blocks) {
    const start = Date.parse(block.start), end = Date.parse(block.end);
    const duration = (end - start) / 60_000, gap = (start - last) / 60_000;
    expect(gap).toBeGreaterThanOrEqual(0);
    if (gap >= 10) study = 0;
    if (gap >= 60 || block.task_id[0] !== course) courseStudy = 0;
    course = block.task_id[0]!;
    expect(start).toBeGreaterThanOrEqual(returnAt.get(course) ?? -Infinity);
    study += duration;
    courseStudy += duration;
    expect(study).toBeLessThanOrEqual(60);
    expect(courseStudy).toBeLessThanOrEqual(120);
    if (courseStudy === 120) returnAt.set(course, end + 60 * 60_000);
    last = end;
  }
}
describe("같은 과목은 보통 휴식을 포함한 한 묶음에서 최대 120분 공부한다", () => {
  it("중단원이 다른 두 과업으로 120분을 채우고 다른 과목 후 이어서 공부한다", () => {
    const r = plan({ A1: 60, A2: 60, A3: 30, B1: 20 }, [window(1, "09:00", "12:40")]);
    expect(r.unplaced).toEqual([]);
    expect(r.blocks.map(b => b.task_id)).toEqual(["A1", "A2", "B1", "A3"]);
    expect(r.blocks.at(-1)).toMatchObject(window(1, "12:10", "12:40"));
    verify(r);
  });
  it("긴 과업 도중 다른 과목으로 전환하고 돌아와 모든 조각과 선행조건을 보존한다", () => {
    const r = plan({ A1: 150, A2: 10, B1: 20 }, [window(1, "09:00", "12:50")], {
      tasks: [task("A1"), { ...task("A2", "RECALL"), required_unit_ids: ["A1"] }, task("B1")],
    });
    expect(r.unplaced).toEqual([]);
    expect(r.blocks.map(b => [b.task_id, b.split_index])).toEqual([["A1",0], ["A1",1], ["B1",0], ["A1",2], ["A2",0]]);
    verify(r);
  });
  it("120분에 도달한 뒤 다른 과목이 없으면 60분 공백부터 같은 과목을 재개한다", () => {
    const r = plan({ A1: 130 }, [window(1, "09:00", "12:20")]);
    expect(r.unplaced).toEqual([]);
    expect(r.blocks[2]).toMatchObject(window(1, "12:10", "12:20"));
    verify(r);
  });
  it("자정을 거쳐도 짧은 휴식은 누적을 유지하고 남은 학습은 다음 가용시간으로 옮긴다", () => {
    const r = plan({ A1: 60, A2: 60, A3: 30 }, [
      { start: at(1, "22:00"), end: at(2, "01:00") }, window(2, "09:00", "09:30"),
    ]);
    expect(r.unplaced).toEqual([]);
    expect(r.blocks.at(-1)).toMatchObject({ task_id: "A3", ...window(2, "09:00", "09:30") });
    verify(r);
  });
  it("다른 활동도 같은 과목으로 세고, 다음 기회가 없는 과업은 조각째 보류한다", () => {
    const r = plan({ A1: 80, A2: 40, A3: 30 }, [window(1, "09:00", "12:00")],
      { tasks: [task("A1"), task("A2", "RECALL"), task("A3", "REVIEW", "A1")] });
    expect(r.unplaced).toEqual([{ task_id: "A3", reason: "NO_CAPACITY" }]);
    expect(r.blocks.some(b => b.task_id === "A3")).toBe(false);
    verify(r);
  });
  it("동률인 두 핵심 과업의 선택지 각각에 같은 상한과 보류 사유를 적용한다", () => {
    const r = plan({ A1: 60, A2: 60, A3: 60 }, [window(1, "09:00", "12:20")]);
    expect(r.conflict).toBeDefined();
    for (const option of r.conflict!.options) {
      verify(option);
      expect(new Set(option.blocks.map(b => b.task_id)).size).toBe(2);
      expect(option.unplaced).toHaveLength(1);
    }
  });
  it("재계획은 06시를 걸친 기존 학습도 합산하고, 다른 과목이 있으면 즉시 전환한다", () => {
    const preservedStudyBlocks = [
      { course_id: "A", ...window(1, "04:00", "05:00") },
      { course_id: "A", ...window(1, "05:10", "06:10") },
    ];
    const options = { now: at(1, "06:20"), preservedStudyBlocks };
    const windows = [window(1, "06:20", "08:00")];
    const one = plan({ A1: 20 }, windows, options);
    expect(one.blocks[0]).toMatchObject(window(1, "07:10", "07:30"));
    const two = plan({ A1: 20, B1: 30 }, windows, options);
    expect(two.blocks.map(b => b.task_id)).toEqual(["B1", "A1"]);
    expect(two.blocks[0]).toMatchObject(window(1, "06:20", "06:50"));
    expect(two.blocks[1]).toMatchObject(window(1, "07:10", "07:30"));
  });
  it.each([0, 10, 50])("23:20 뒤 다른 과목을 %i분 공부해도 00:19는 금지하고 00:20에 복귀한다", (otherMinutes) => {
    const preserved = [
      { course_id: "A", ...window(1, "21:10", "22:10") },
      { course_id: "A", ...window(1, "22:20", "23:20") },
    ];
    if (otherMinutes) preserved.push({ course_id: "B", start: at(1, "23:30"),
      end: new Date(Date.parse(at(1, "23:30")) + otherMinutes * 60_000).toISOString() });
    const r = plan({ A1: 10 }, [window(2, "00:19", "00:30")],
      { now: at(2, "00:19"), preservedStudyBlocks: preserved });
    expect(r.blocks).toEqual([expect.objectContaining({ task_id: "A1", ...window(2, "00:20", "00:30") })]);
  });
  it("미래에 고정된 같은 과목 두 블록 앞에 무리하게 끼워 넣지 않고, 남은 자리로 옮긴다", () => {
    const r = plan({ A1: 60 }, [window(1, "10:10", "13:20"), window(1, "14:20", "15:20")], {
      preservedStudyBlocks: [
        { course_id: "A", ...window(1, "11:10", "12:10") },
        { course_id: "A", ...window(1, "12:20", "13:20") },
      ],
    });
    expect(r.unplaced).toEqual([]);
    expect(r.blocks[0]).toMatchObject(window(1, "14:20", "15:20"));
  });
  it("복습을 목표일로 옮겨 기존 과목 전환이 사라질 때도 120분 상한을 지킨다", () => {
    const review = { ...task("Br", "REVIEW", "B"), tier: "EXTRA" as const, review_anchor_task_id: "Bl" };
    const done = { ...task("Bl", "LEARN", "B"), remaining_percent: 0 };
    const r = plan({ A1: 60, A2: 60, A3: 20, Br: 20 },
      [window(1, "09:00", "12:00"), window(2, "09:00", "09:20")], {
        tasks: [task("A1"), task("A2"), task("A3"), done, review],
        completedTaskEnds: { Bl: "2026-11-29T09:00:00+09:00" },
      });
    expect(r.unplaced).toEqual([]);
    expect(r.blocks.map(b => b.task_id)).toEqual(["A1", "A2", "Br", "A3"]);
    verify(r);
  });
  it("120분을 이미 채운 과목은 다른 과목을 공부해도 자정 시험 마감 전에 다시 열리지 않는다", () => {
    const r = plan({ A1: 10, B1: 60 },
      [{ start: at(1, "23:20"), end: at(2, "02:00") }], {
        courses: [{ ...courses[0]!, exam_date: "2026-12-02" }, courses[1]!],
        now: at(1, "23:20"),
        preservedStudyBlocks: [
          { course_id: "A", ...window(1, "21:10", "22:10") },
          { course_id: "A", ...window(1, "22:20", "23:20") },
        ],
      });
    expect(r.unplaced).toContainEqual({ task_id: "A1", reason: "NO_CAPACITY" });
    expect(r.blocks.some(b => b.task_id === "A1")).toBe(false);
    verify(r);
  });
});
