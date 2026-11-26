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
it("5과목 80분 입력에서 모든 과목의 1차와 같은 중단원 2차를 마감 전에 확보한다", () => {
  const data = fiveCourses(80);
  const result = schedule(data);
  const ids = new Set(result.blocks.map(b => b.task_id));
  const kept = data.tasks.filter(t => ids.has(t.task_id));
  expect(kept.filter(t => t.tier === "CORE")).toHaveLength(26);
  for (const course of data.courses) {
    const reviews = kept.filter(t => t.course_id === course.course_id && t.activity === "REVIEW");
    const second = reviews.find(t => t.round_no === 2);
    expect(second).toBeDefined();
    expect(reviews.some(t => t.task_id === second!.review_anchor_task_id && t.round_no === 1)).toBe(true);
  }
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
});

it("60분 입력에서 핵심 26건과 전 과목의 1차를 지키고 남는 자리에 2차를 배정한다", () => {
  const data = fiveCourses(60);
  const result = schedule(data);
  const ids = new Set(result.blocks.map(b => b.task_id));
  const kept = data.tasks.filter(t => ids.has(t.task_id));
  expect(kept.filter(t => t.tier === "CORE")).toHaveLength(26);
  const reviews = kept.filter(t => t.activity === "REVIEW");
  expect(new Set(reviews.filter(t => t.round_no === 1).map(t => t.course_id)).size).toBe(5);
  expect(reviews.some(t => t.round_no === 2)).toBe(true);
  expect(result.unplaced.some(hold => data.tasks.find(t => t.task_id === hold.task_id)?.round_no === 2)).toBe(true);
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
    return reservationDraft(data, ticks, [])?.blocks.map(b => b.task_id);
  }
  expect(reserve(20)).toEqual(["u2"]);
  expect(reserve(40)).toEqual(["u1", "u2"]);
});

function twoRoundInput(minutes: number, firstDone = false) {
  const tasks = courses.flatMap(c => ["a", "b"].flatMap(suffix => {
    const unit = c.course_id + suffix;
    return [1, 2].map(round => {
      const item = task(unit + round, c.course_id, "REVIEW", firstDone && round === 1 ? 0 : 100);
      return { ...item, series_id: unit, round_no: round, review_anchor_task_id: round === 2 ? unit + "1" : null,
        items: [{ ...item.items[0]!, scope_ref: { kind: "UNIT" as const, id: unit } }] };
    });
  }));
  return { ...input, tasks, estimatedMinutes: Object.fromEntries(tasks.map(t => [t.task_id, 10])),
    windows: [{ start: input.now, end: new Date(Date.parse(input.now) + minutes * 60_000).toISOString() }] };
}

it("두 과목의 1차를 확보한 다음 같은 중단원 2차를 과목별로 한 번씩 배정한다", () => {
  const data = twoRoundInput(40);
  const plan = schedule(data);
  const ids = plan.blocks.map(b => b.task_id);
  for (const course of courses) {
    const second = data.tasks.find(t => t.course_id === course.course_id && t.round_no === 2 && ids.includes(t.task_id));
    expect(second).toBeDefined();
    expect(ids.indexOf(second!.review_anchor_task_id!)).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf(second!.review_anchor_task_id!)).toBeLessThan(ids.indexOf(second!.task_id));
  }
  expect(plan.unplaced).toHaveLength(4);
});

it("1차를 끝낸 뒤 체크된 NORMAL의 보류 2차가 미체크 HIGH보다 먼저다", () => {
  const data = twoRoundInput(10, true);
  const original = schedule(data);
  expect(original.blocks[0]!.task_id).toMatch(/^high/);
  const updated = schedule({ ...data, reviewNeededUnitIds: ["lowb"] });
  expect(original.unplaced.map(h => h.task_id)).toContain("lowb2");
  expect(updated.blocks.map(b => b.task_id)).toEqual(["lowb2"]);
  expect(schedule({ ...data, reviewNeededUnitIds: ["lowb", "higha"] }).blocks[0]!.task_id).toBe("higha2");
});

it("2차 체크가 있어도 다른 과목의 유일한 1차 자리를 빼앗지 않는다", () => {
  const data = twoRoundInput(20);
  const plan = schedule({ ...data, reviewNeededUnitIds: ["lowa"] });
  expect(plan.blocks.map(b => b.task_id).sort()).toEqual(["higha1", "lowa1"]);
});

it("완료시각만 넘어온 1차도 과목 확보에 포함해 체크한 2차가 추가 1차와 경쟁할 수 있다", () => {
  const data = twoRoundInput(10);
  const history = data.tasks.find(t => t.task_id === "higha1")!;
  const normal = data.tasks.filter(t => t.task_id === "lowa1" || t.task_id === "lowb2");
  const plan = schedule({ ...data, tasks: [{ ...history, remaining_percent: 0 }, ...normal],
    completedTaskEnds: { lowb1: "2026-11-30T00:00:00Z" }, reviewNeededUnitIds: ["lowb"] });
  expect(plan.blocks.map(b => b.task_id)).toEqual(["lowb2"]);
});

it("목표일·과목 중요도까지 같은 1차 한 자리도 표시된 중단원을 보류에서 올린다", () => {
  const data = twoRoundInput(10);
  const tasks = data.tasks.filter(t => t.course_id === "high" && t.round_no === 1);
  const plan = schedule({ ...data, tasks, reviewNeededUnitIds: ["highb"] });
  expect(plan.blocks.map(b => b.task_id)).toEqual(["highb1"]);
});
