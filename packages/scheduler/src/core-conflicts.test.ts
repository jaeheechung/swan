import { expect, it } from "vitest";
import { Course, Task } from "@swan/contracts";
import { schedule } from "./index";

function example(high: boolean, minutes: number, requiresMissingUnit = false) {
  const courses = ["B", "A"].map(id => Course.parse({ course_id: id, name: id, exam_date: "2026-12-12",
    priority_level: high && id === "A" ? "HIGH" : "NORMAL" }));
  const tasks = courses.map(c => Task.parse({ task_id: c.name, course_id: c.course_id, series_id: c.name, activity: "LEARN",
    round_no: 1, tier: "CORE", required_unit_ids: requiresMissingUnit && c.name === "B" ? ["missing"] : [],
    items: [{ item_id: c.name, task_id: c.name, scope_ref: { kind: "UNIT", id: c.name }, order: 0 }] }));
  const start = "2026-12-01T10:00:00Z";
  return schedule({ courses, tasks, now: start, completedUnitIds: [], estimatedMinutes: { A: 27, B: 27 },
    windows: [{ start, end: new Date(Date.parse(start) + minutes * 60_000).toISOString() }] });
}

it("한 자리만 있으면 중요도가 더 높은 핵심을 자동 배정한다", () => {
  const plan = example(true, 30);
  expect(plan.blocks.map(b => b.task_id)).toEqual(["A"]);
  expect(plan.conflict).toBeUndefined();
});
it("핵심이 동률이면 같은 가용 구간에서 각각 하나를 살리는 두 안을 반환한다", () => {
  const { conflict } = example(false, 30);
  expect(conflict?.options.map(p => p.blocks.map(b => b.task_id))).toEqual([["B"], ["A"]]);
  expect(conflict?.options.map(p => p.unplaced.map(h => h.task_id))).toEqual([["A"], ["B"]]);
});
it("두 과업을 모두 넣을 수 있거나 한 쪽의 선행조건이 막히면 선택을 요구하지 않는다", () => {
  expect(example(false, 60).conflict).toBeUndefined();
  expect(example(false, 30, true).conflict).toBeUndefined();
});

it("HIGH 과목 없는 일정에서도 다른 과목의 추가 복습에 마지막 핵심 자리를 내주지 않는다", () => {
  const courses = ["A", "B"].map((id, i) => Course.parse({
    course_id: id, name: id, exam_date: i === 0 ? "2026-12-04" : "2026-12-05", priority_level: "NORMAL",
  }));
  const tasks = courses.map(c => Task.parse({ task_id: c.name, course_id: c.course_id, series_id: c.name,
    round_no: 1, required_unit_ids: [], activity: c.name === "A" ? "REVIEW" : "LEARN", tier: c.name === "A" ? "EXTRA" : "CORE",
    items: [{ item_id: c.name, task_id: c.name, order: 0, scope_ref: { kind: "UNIT", id: c.name } }] }));
  const now = "2026-12-01T10:00:00Z";
  const plan = schedule({ now, tasks, courses, estimatedMinutes: { A: 20, B: 20 }, completedUnitIds: [],
    windows: [{ start: now, end: "2026-12-01T10:20:00Z" }] });
  expect(plan.blocks.map(b => b.task_id)).toEqual(["B"]);
  expect(plan.unplaced).toEqual([{ task_id: "A", reason: "NO_CAPACITY" }]);
});
