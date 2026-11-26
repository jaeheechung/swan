import { describe, expect, it } from "vitest";
import { Course, Task } from "@swan/contracts";
import { schedule, type ScheduleInput } from "./index";

const course = Course.parse({ course_id: "c", name: "물리", exam_date: "2026-12-12" });
function task(id: string, activity: Task["activity"], unit = id): Task {
  return Task.parse({
    task_id: id, course_id: "c", series_id: id, activity, tier: "CORE", round_no: 1,
    required_unit_ids: [], items: [{ item_id: id, task_id: id, order: 0,
      scope_ref: { kind: activity === "RECALL" ? "QUESTION" : "UNIT", id: unit } }],
  });
}
const learn = { ...task("remaining", "LEARN", "unit4"), remaining_percent: 30 };
const paper = task("paper", "RECALL");
const review = task("review", "REVIEW", "unit2");
const otherUnits = ["unit2", "unit3"].map(u => ({ ...task(u, "LEARN"), remaining_percent: 0 }));
function plan(tasks: Task[], changes: Partial<ScheduleInput> = {}) {
  return schedule({
    now: "2026-12-01T00:00:00Z", courses: [course], tasks: [...tasks, ...otherUnits],
    estimatedMinutes: { remaining: 80, paper: 20, review: 20 }, completedUnitIds: ["unit2", "unit3"],
    windows: [{ start: "2026-12-01T00:00:00Z", end: "2026-12-01T05:00:00Z" }], ...changes,
  });
}

describe("과목 전 범위 학습 → 기출이 있으면 기출 → 중단원 복습", () => {
  it("잔여 학습의 모든 조각이 끝난 뒤 기출과 복습을 배정한다", () => {
    const result = plan([review, paper, learn]);
    const pieces = result.blocks.filter(b => b.task_id === learn.task_id);
    expect(pieces.length).toBeGreaterThan(1);
    const paperBlock = result.blocks.find(b => b.task_id === "paper")!;
    expect(pieces.at(-1)!.end <= paperBlock.start).toBe(true);
    expect(paperBlock.end <= result.blocks.find(b => b.task_id === "review")!.start).toBe(true);
    expect(result.unplaced).toEqual([]);
  });
  it("기출이 없어도 전 범위 학습 전에는 복습을 열지 않는다", () => {
    const blocked = plan([review, learn], { estimatedMinutes: { remaining: 600, review: 20 } });
    expect(blocked.unplaced).toContainEqual({ task_id: "review", reason: "PREREQUISITE" });
    const done = plan([review, { ...learn, remaining_percent: 0 }]);
    expect(done.blocks.map(b => b.task_id)).toEqual(["review"]);
  });
  it("실행 중인 학습 또는 기출은 완료된 선행 과업으로 세지 않는다", () => {
    for (const locked of [learn, paper]) {
      const result = plan([review], { inProgressTasks: [locked], completedUnitIds: ["unit2", "unit3", "unit4"] });
      expect(result.blocks).toEqual([]);
      expect(result.unplaced).toEqual([{ task_id: "review", reason: "PREREQUISITE" }]);
    }
  });
});
