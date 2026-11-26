import { expect, it } from "vitest";
import { Course, Task } from "@swan/contracts";
import { schedule } from "../src/index";
import { reservationDraft, studyTicks } from "../src/reservation-grid";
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
  const lastExam = Math.max(...data.courses.map(c => Date.parse(c.exam_date + "T00:00:00+09:00")));
  const before = reservationDraft(data, studyTicks(data.windows, lastExam), data.tasks.filter(t => t.tier === "CORE"), new Map());
  expect(before).toBeDefined();
  const originalIds = new Set(before!.blocks.map(b => b.task_id));
  const originalReviews = data.tasks.filter(t => t.activity === "REVIEW" && originalIds.has(t.task_id));
  expect(originalReviews).toHaveLength(14);
  expect(originalReviews.filter(t => t.course_id === "FIN")).toHaveLength(3);
  expect(originalReviews.filter(t => t.course_id === "CAL")).toHaveLength(0);
  const result = schedule(data);
  const ids = new Set(result.blocks.map(b => b.task_id));
  const kept = data.tasks.filter(t => ids.has(t.task_id));
  const count = (c: string) => kept.filter(t => t.course_id === c && t.activity === "REVIEW" && t.round_no === 1).length;
  expect(kept.filter(t => t.tier === "CORE")).toHaveLength(26);
  expect(kept.filter(t => t.activity === "REVIEW")).toHaveLength(14);
  expect(kept.filter(t => t.course_id === "FIN" && t.activity === "REVIEW")).toHaveLength(2);
  expect(kept.filter(t => t.course_id === "CAL" && t.activity === "REVIEW")).toHaveLength(1);
  expect(kept.filter(t => t.course_id === "AI" && t.activity === "REVIEW")).toHaveLength(7);
  const sorted = [...result.blocks].sort((a,b) => Date.parse(a.start) - Date.parse(b.start));
  let previousEnd = -Infinity, study = 0;
  for (const b of sorted) {
    const start = Date.parse(b.start), end = Date.parse(b.end);
    const t = data.tasks.find(t => t.task_id === b.task_id)!;
    const course = data.courses.find(c => c.course_id === t.course_id)!;
    expect(start).toBeGreaterThanOrEqual(previousEnd);
    expect(end).toBeLessThanOrEqual(Date.parse(course.exam_date + "T00:00:00+09:00"));
    expect(data.windows.some(w => start >= Date.parse(w.start) && end <= Date.parse(w.end))).toBe(true);
    if (start - previousEnd >= 10 * 60_000) study = 0;
    study += (end - start) / 60_000;
    expect(study).toBeLessThanOrEqual(60);
    previousEnd = end;
  }
  expect(count("CAL")).toBe(1);
  expect(count("AI")).toBeGreaterThanOrEqual(1);
});

it("60분 입력에서도 우선순위가 낮은 과목의 남은 자리가 너무 늦으면 다른 HIGH의 추가 복습을 양보한다", () => {
  const data = fiveCourses(60);
  const result = schedule(data);
  const ids = new Set(result.blocks.map(b => b.task_id));
  const kept = data.tasks.filter(t => ids.has(t.task_id));
  expect(kept.filter(t => t.tier === "CORE")).toHaveLength(26);
  expect(kept.filter(t => t.activity === "REVIEW")).toHaveLength(9);
  expect(kept.filter(t => t.course_id === "CAL" && t.activity === "REVIEW")).toHaveLength(1);
  expect(kept.some(t => t.course_id === "AI" && t.activity === "REVIEW" && t.round_no === 1)).toBe(true);
});

it("재계획으로 완료된 기출은 다시 배정하지 않고 첫 복습 잔여량만 미래에 예약한다", () => {
  const result = schedule({
    ...input, now: "2026-12-01T00:30:00Z",
    tasks: [input.tasks[0]!, { ...input.tasks[1]!, remaining_percent: 0 }, { ...input.tasks[2]!, remaining_percent: 30 }],
    estimatedMinutes: { other: 10, paper: 0, first: 6 },
    completedTaskEnds: { paper: "2026-12-01T00:20:00Z" },
  });
  expect(result.blocks).toEqual([{task_id: "first", start: "2026-12-01T00:30:00.000Z", end: "2026-12-01T00:40:00.000Z", split_index: 0}]);
});

it("연속 자리가 없는 70분 HIGH 복습도 각 가용 구간의 조각을 이어서 예약한다", () => {
  const result = schedule({
    ...input, tasks: [input.tasks[0]!, input.tasks[2]!], estimatedMinutes: { other: 20, first: 70 },
    windows: [
      {start: "2026-12-01T00:00:00Z", end: "2026-12-01T00:40:00Z"},
      {start: "2026-12-02T00:00:00Z", end: "2026-12-02T00:30:00Z"},
    ],
  });
  expect(result.blocks.map(b => [b.task_id, b.split_index])).toEqual([["first", 0], ["first", 1]]);
  expect(result.unplaced).toEqual([{ task_id: "other", reason: "NO_CAPACITY" }]);
});

it("진행 중 기출이 남은 HIGH는 예약할 수 없고 다른 과목의 유효한 배정을 유지한다", () => {
  const result = schedule({
    ...input, tasks: [input.tasks[0]!, input.tasks[2]!], inProgressTasks: [input.tasks[1]!],
    estimatedMinutes: { other: 20, first: 20 },
  });
  expect(result.blocks.map(b => b.task_id)).toEqual(["other"]);
  expect(result.unplaced).toContainEqual({ task_id: "first", reason: "PREREQUISITE" });
});

it("CORE 복습과 EXTRA 학습이 있는 기존 입력에서도 각 과업은 최대 한 번만 배정한다", () => {
  const mixed = [{ ...task("extra-learn", "high", "LEARN"), tier: "EXTRA" as const },
    task("core-review", "low", "REVIEW"), task("high-review", "high", "REVIEW")];
  mixed[1]!.tier = "CORE";
  const result = schedule({ ...input, tasks: mixed, estimatedMinutes: { "extra-learn": 10, "core-review": 20, "high-review": 10 } });
  expect(result.blocks.map(b => b.task_id).sort()).toEqual(["core-review", "extra-learn", "high-review"]);
});

it("예약 시점에 동률인 첫 복습은 실제로 한 자리만 남을 때만 학생의 복습 표시를 우선한다", () => {
  const reviews = ["u1", "u2"].map(unit => {
    const review = task(unit, "high", "REVIEW");
    return { ...review, items: [{ ...review.items[0]!, scope_ref: { kind: "UNIT" as const, id: unit } }] };
  });
  const start = Date.parse(input.now);
  function reserve(minutes: number) {
    const data = { ...input, tasks: reviews, estimatedMinutes: { u1: 20, u2: 20 }, reviewNeededUnitIds: ["u2"],
      windows: [{ start: input.now, end: new Date(start + minutes * 60_000).toISOString() }] };
    const ticks = studyTicks(data.windows, Infinity);
    return reservationDraft(data, ticks, [], new Map([["high", { start, length: 2 }]]))?.blocks.map(b => b.task_id);
  }
  expect(reserve(20)).toEqual(["u2"]);
  expect(reserve(40)).toEqual(["u1", "u2"]);
});
