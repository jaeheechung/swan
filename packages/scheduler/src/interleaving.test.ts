import type { ScheduleInput } from "./index";
import { Course, Task } from "@swan/contracts";
import { schedule } from "./index";
import { expect, it } from "vitest";

const iso = (day: number, time = "10:00") => `2026-12-${String(day).padStart(2, "0")}T${time}:00+09:00`;
const window = (day: number, end = "11:00") => ({ start: iso(day), end: iso(day, end) });
const atDay = (start: string) => new Date(Date.parse(start) + 9 * 3_600_000).getUTCDate();
const course = Course.parse({ course_id: "c", name: "수학", exam_date: "2026-12-21" });
function task(id: string, unit: string, activity: Task["activity"], round = 1, anchor?: string): Task {
  return Task.parse({ task_id: id, course_id: "c", series_id: unit + activity, round_no: round,
    activity, tier: activity === "REVIEW" ? "EXTRA" : "CORE", review_anchor_task_id: anchor,
    required_unit_ids: [], items: [{ item_id: id + "-i", task_id: id, order: 0, scope_ref: { kind: "UNIT", id: unit } }] });
}
function input(tasks: Task[], overrides: Partial<ScheduleInput> = {}): ScheduleInput {
  return { now: iso(1, "00:00"), courses: [course], tasks, completedUnitIds: [], windows: [1, 2, 4, 6, 8, 10, 12, 15, 18, 20].map((d) => window(d)),
    estimatedMinutes: Object.fromEntries(tasks.map((t) => [t.task_id, 9])), ...overrides };
}
const units = ["A", "B", "C", "D"].map((unit_id, display_order) => ({ unit_id, display_order,
  name: unit_id, chapter_id: unit_id === "D" ? "other" : "chapter" }));
const reviews = (id: string, unit = id[0]!, round = Number(id[1]!)) => task(id, unit, "REVIEW", round);
const done = (id: string) => ({ ...reviews(id), remaining_percent: 0 });
const order = (i: ScheduleInput) => [...new Set(schedule({ ...i, units }).blocks.map((b) => b.task_id))];
it("그날 같은 대단원의 새 중단원부터 한 과업씩, 모두 나왔으면 가장 오래된 단원부터 복귀한다", () => {
  const tasks = ["A1", "A2", "B1", "B2", "C1", "C2"].map((id) => reviews(id));
  // 2차 목표일(12/11) 근처 자리를 12/10 하나로 둔다. 뒤에 빈 날이 있으면 #230 마지막 차수 고르기가 2차를 여러 날로 나눈다.
  expect(order(input(tasks, { windows: [window(1), window(10)] }))).toEqual(["A1", "B1", "C1", "A2", "B2", "C2"]);
});
it("마지막 자리에서 직전에 실제 완료한 과업에 따라 다음 후보가 바뀐다", () => {
  const tasks = [done("A1"), done("B1"), reviews("A2"), reviews("B2")];
  const i = input(tasks, { now: iso(2), windows: [window(2, "10:10")] });
  expect(order({ ...i, completedTaskEnds: { A1: iso(2, "08:00"), B1: iso(2, "09:00") } })).toEqual(["A2"]);
  expect(order({ ...i, completedTaskEnds: { B1: iso(2, "08:00"), A1: iso(2, "09:00") } })).toEqual(["B2"]);
});
it("같은 날 휴식과 여러 조각은 횟수를 늘리지 않으며 날짜·대단원·활동이 바뀌면 이력을 끊는다", () => {
  const tasks = [done("A1"), done("B1"), reviews("A2"), reviews("B2")];
  const i = input(tasks, { now: iso(2), windows: [window(2, "10:10")] });
  expect(order({ ...i, completedTaskEnds: { A1: iso(1, "23:59") } })).toEqual(["A2"]);
  for (const separator of [done("D1"), { ...task("learn", "B", "LEARN"), remaining_percent: 0 }]) {
    expect(order({ ...i, tasks: [...tasks, separator], completedTaskEnds: { A1: iso(2, "08:00"), [separator.task_id]: iso(2, "09:00") } })).toEqual(["A2"]);
  }
  const split = input([reviews("A1"), reviews("B1"), reviews("A2")], { estimatedMinutes: { A1: 70, B1: 9, A2: 9 },
    windows: [window(1, "11:00"), { start: iso(1, "12:00"), end: iso(1, "13:30") }] });
  expect(order(split)).toEqual(["A1", "B1", "A2"]);
});
it("자정에는 교차 순서를 이어가고 한국 시각 06:00에 새 학습일을 시작한다", () => {
  const tasks = [done("A1"), done("B1"), reviews("A2"), reviews("B2")];
  function next(start: string, end: string, lastReview: string) {
    const earlier = new Date(Date.parse(lastReview) - 60_000).toISOString();
    return order(input(tasks, { now: start, windows: [{ start, end }], completedTaskEnds: { B1: earlier, A1: lastReview } }));
  }
  expect(next(iso(2, "00:00"), iso(2, "00:10"), iso(1, "23:59"))).toEqual(["B2"]);
  expect(next(iso(2, "06:00"), iso(2, "06:10"), iso(2, "05:59"))).toEqual(["A2"]);
});
it("목표일이 더 적절한 중단원과 핵심 과업을 교차보다 먼저 둔다", () => {
  const a = { ...task("la", "A", "LEARN"), remaining_percent: 0 }, b = { ...task("lb", "B", "LEARN"), remaining_percent: 0 };
  const history = { ...task("prior", "A", "REVIEW"), remaining_percent: 0 };
  const i = input([a, b, history, { ...reviews("B1"), review_anchor_task_id: "lb" }, { ...reviews("A1"), review_anchor_task_id: "la" }],
    { now: iso(8), windows: [window(8, "10:10")], completedTaskEnds: { la: iso(4), lb: iso(7), prior: iso(8, "09:00") } });
  expect(order(i)).toEqual(["A1"]);
  // Both would lose their only seat. An earlier target takes precedence over chapter rotation.
  expect(order({ ...i, completedTaskEnds: { ...i.completedTaskEnds, lb: iso(1) } })).toEqual(["B1"]);
  expect(order({ ...i, estimatedMinutes: { ...i.estimatedMinutes, paper: 9 }, tasks: [...i.tasks, task("paper", "A", "RECALL")] })).toEqual(["paper"]);
});
