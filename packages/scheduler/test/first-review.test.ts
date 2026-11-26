import { expect, it } from "vitest";
import { Course, Task } from "@swan/contracts";
import { schedule } from "../src/index";
import { fiveCourses } from "./fixtures/five-courses";

function task(id: string, course: string, kind: Task["activity"], remaining = 100) {
  return Task.parse({ task_id: id, course_id: course, series_id: id, activity: kind, round_no: 1,
    tier: kind === "REVIEW" ? "EXTRA" : "CORE", remaining_percent: remaining, required_unit_ids: [],
    items: [{ item_id: id, task_id: id, order: 0, scope_ref: { kind: "UNIT", id: course } }] });
}
const courses = [
  Course.parse({ course_id: "low", name: "금융", priority_level: "NORMAL", exam_date: "2026-12-10" }),
  Course.parse({ course_id: "high", name: "미적분", priority_level: "HIGH", exam_date: "2026-12-11" }),
];
const input = { courses, tasks: [task("other", "low", "REVIEW"), task("paper", "high", "RECALL"), task("first", "high", "REVIEW")],
  now: "2026-12-01T00:00:00Z", windows: [{ start: "2026-12-01T00:00:00Z", end: "2026-12-01T00:40:00Z" }],
  estimatedMinutes: { other: 18, paper: 18, first: 18 }, completedUnitIds: [] };

it("다른 과목 복습을 양보하고 HIGH 기출과 첫 복습을 함께 넣는다", () => {
  const plan = schedule(input);
  expect(plan.blocks.map(b => b.task_id)).toEqual(["paper", "first"]);
  expect(plan.unplaced.map(h => h.task_id)).toEqual(["other"]);
});
it("실제로 마친 첫 복습은 과목 예약을 이미 충족하며 무리한 예약은 핵심을 밀지 않는다", () => {
  const covered = schedule({ ...input, tasks: [...input.tasks, task("done", "high", "REVIEW", 0)] });
  expect(covered.blocks.some(b => b.task_id === "other")).toBe(true);
  const noRoom = schedule({ ...input, tasks: [task("other", "low", "LEARN"), ...input.tasks.slice(1)] });
  expect(noRoom.unplaced.map(h => h.task_id)).toContain("first");
  expect(noRoom.blocks.map(b => b.task_id)).toEqual(["other", "paper"]);
});
it("5과목 80분 입력에서 HIGH AI와 미적분 첫 복습 배정 결과를 확인한다", () => {
  const data = fiveCourses(80);
  const result = schedule(data);
  const ids = new Set(result.blocks.map(b => b.task_id));
  const kept = data.tasks.filter(t => ids.has(t.task_id));
  const count = (c: string) => kept.filter(t => t.course_id === c && t.activity === "REVIEW" && t.round_no === 1).length;
  console.info("five course 80", kept.filter(t=>t.tier === "CORE").length, kept.filter(t=>t.activity==="REVIEW").length, count("CAL"), count("AI"));
  expect(count("CAL")).toBeGreaterThanOrEqual(1);
  expect(count("AI")).toBeGreaterThanOrEqual(1);
});
