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

import { firstReviewGap } from "./review-target";
const learn = task("learn", "A", "LEARN"), first = task("r1", "A", "REVIEW", 1, "learn");
const daysOf = (i: ScheduleInput, id: string) => schedule(i).blocks.filter((b) => b.task_id === id).map((b) => atDay(b.start));

it("한국 달력으로 보간하고 기준점·외삽·반일 올림을 적용한다", () => {
  expect([1, 5, 10, 20, 43, 82, 377, 500].map(firstReviewGap)).toEqual([0, 2, 3, 5, 8, 12, 27, 27]);
});
it("최초 계획은 실제 배정한 학습 마지막 조각을 기준으로 삼는다", () => {
  const i = input([learn, first], { estimatedMinutes: { learn: 50, r1: 9 }, windows: [window(1, "10:20"), window(2), window(6), window(8)] });
  expect(daysOf(i, "learn")).toEqual([1, 2]);
  expect(daysOf(i, "r1")).toEqual([6]); // 12/2 + 4일
});
it("같은 과업·가용시간에서 완수 시각만 바꾸면 목표일이 바뀐다", () => {
  const i = input([{ ...learn, remaining_percent: 0 }, first], { now: iso(5), windows: [6, 8, 10].map((d) => window(d)) });
  // 12/1 + 5 = 12/6; 12/4 + 4 = 12/8. UTC로는 아직 전날인 기록이다.
  expect(daysOf({ ...i, completedTaskEnds: { learn: iso(1, "00:10") } }, "r1")).toEqual([6]);
  expect(daysOf({ ...i, completedTaskEnds: { learn: iso(4, "00:10") } }, "r1")).toEqual([8]);
  expect(daysOf(i, "r1")).toEqual([6]); // 완료 날짜 미상: 현재 시각을 기준일로 만들어내지 않는다.
});
it("명시 기준 학습이 다른 단원이더라도 연결된 과업의 시각을 사용한다", () => {
  const other = task("other", "B", "LEARN");
  const i = input([{ ...learn, remaining_percent: 0 }, { ...other, remaining_percent: 0 }, { ...first, review_anchor_task_id: "other" }], {
    now: iso(5), completedTaskEnds: { learn: iso(1), other: iso(4) } });
  expect(daysOf(i, "r1")).toEqual([8]);
});
it("직전 복습 후 남은 9일에 2회이면 3일·6일 뒤로 배정한다", () => {
  const second = task("r2", "A", "REVIEW", 2, "r1"), third = task("r3", "A", "REVIEW", 3, "r2");
  const i = input([{ ...first, remaining_percent: 0 }, second, third], { now: iso(13), completedTaskEnds: { r1: iso(12) } });
  expect(daysOf(i, "r2")).toEqual([15]);
  expect(daysOf(i, "r3")).toEqual([18]);
});
it("목표일 양옆이 같으면 이른 날, 기출이 늦으면 기출 완료 이후로 배정한다", () => {
  const paper = task("paper", "A", "RECALL");
  const shared = { windows: [window(5), window(7)], completedTaskEnds: { learn: iso(1) }, now: iso(4) };
  const done = { ...learn, remaining_percent: 0 };
  expect(daysOf(input([done, first], shared), "r1")).toEqual([5]);
  const i = input([done, paper, first], { ...shared, estimatedMinutes: { paper: 60, r1: 9 }, windows: [window(7, "10:30"), window(8, "10:50"), window(9)] });
  expect(daysOf(i, "r1")).toEqual([8]);
});
it("같은 핵심 과업·후속 복습을 보존하고 보류된 기준 과업은 완료로 세지 않는다", () => {
  const second = task("r2", "A", "REVIEW", 2, "r1");
  const i = input([{ ...learn, remaining_percent: 0 }, first, second], {
    completedTaskEnds: { learn: iso(1) }, windows: [window(4, "10:10"), window(6, "10:10")] });
  expect(daysOf(i, "r1")).toEqual([4]);
  expect(daysOf(i, "r2")).toEqual([6]);
  const held = schedule(input([learn, first], { windows: [window(1)], estimatedMinutes: { learn: 120, r1: 9 } }));
  expect(held.blocks).toEqual([]);
  expect(held.unplaced).toContainEqual({ task_id: "r1", reason: "PREREQUISITE" });
});

it("같은 자리 경쟁에서 중요도, 동률이면 대체 일자의 오차를 반영해 두 복습을 모두 지킨다", () => {
  const other = { ...course, course_id: "c2", exam_date: "2026-12-22", priority_level: "HIGH" as const };
  const a = { ...learn, remaining_percent: 0 }, b = { ...task("learnB", "B", "LEARN"), remaining_percent: 0, course_id: "c2" };
  const rb = { ...task("rb", "B", "REVIEW", 1, "learnB"), course_id: "c2" };
  const i = input([a, b, first, rb], { courses: [course, other], completedTaskEnds: { learn: iso(1), learnB: iso(1) },
    now: iso(5), windows: [window(6, "10:10"), window(8, "10:10")] });
  expect(daysOf(i, "rb")).toEqual([6]);
  expect(daysOf(i, "r1")).toEqual([8]);
  expect(daysOf({ ...i, reviewNeededUnitIds: ["A"] }, "r1")).toEqual([8]);
  // At equal course priority the later-deadline review targets Dec 7; Dec 8 is its cheaper alternative.
  expect(daysOf({ ...i, courses: [course, { ...other, priority_level: "NORMAL" }], completedTaskEnds: { learn: iso(1), learnB: iso(2) } }, "r1")).toEqual([6]);
});
it("1차 체크는 한 건만 남기는 동률에서 적용하고, 이미 1차를 확보한 과목은 2차 자리를 얻는다", () => {
  const a = { ...learn, remaining_percent: 0 }, b = { ...task("lb", "B", "LEARN"), remaining_percent: 0 };
  const rb = { ...task("rb", "B", "REVIEW", 1, "lb"), remaining_percent: 30 };
  const i = input([a, b, first, rb], { completedTaskEnds: { learn: iso(1), lb: iso(1) }, now: iso(5), windows: [window(6, "10:10")] });
  expect(daysOf(i, "r1")).toEqual([6]);
  expect(daysOf({ ...i, reviewNeededUnitIds: ["B"] }, "rb")).toEqual([6]);
  const next = task("second", "B", "REVIEW", 2, "rb");
  const done = { ...rb, remaining_percent: 0 };
  const ordinary = input([a, b, first, done, next], { now: iso(5), completedTaskEnds: { learn: iso(1), lb: iso(1), rb: iso(1) },
    windows: [window(6, "10:10")], reviewNeededUnitIds: ["B"] });
  expect(daysOf(ordinary, "second")).toEqual([6]);
});
it("같은 2차 자리에서 체크된 단원은 높은 과목 중요도보다 앞서고 1차 완료 후에도 체크가 유지된다", () => {
  const high = { ...course, course_id: "high", priority_level: "HIGH" as const };
  const highFirst = { ...task("b1", "B", "REVIEW"), course_id: high.course_id, remaining_percent: 0 };
  const highSecond = { ...task("b2", "B", "REVIEW", 2, "b1"), course_id: high.course_id };
  const second = task("a2", "A", "REVIEW", 2, "r1");
  const i = input([highFirst, highSecond, { ...first, remaining_percent: 0 }, second], {
    courses: [high, course], completedTaskEnds: { b1: iso(7), r1: iso(7) }, now: iso(8),
    windows: [window(14, "10:10")],
  });
  expect(daysOf(i, "b2")).toEqual([14]);
  const marked = { ...i, reviewNeededUnitIds: ["A"] };
  expect(daysOf(marked, "a2")).toEqual([14]);
  expect(schedule(marked).unplaced).toEqual([{ task_id: "b2", reason: "NO_CAPACITY" }]);
  const both = { ...marked, windows: [window(14, "10:10"), window(16, "10:10")] };
  expect(daysOf(both, "a2")).toEqual([14]);
  expect(daysOf(both, "b2")).toEqual([16]);
  // A previous completed second review already covers the checked unit's course.
  const covered = { ...task("c2", "C", "REVIEW", 2), remaining_percent: 0 };
  expect(daysOf({ ...marked, tasks: [...marked.tasks, covered] }, "b2")).toEqual([14]);
});
it("2차에는 같은 중단원 1차가 필요하고, 입력에서 빠진 기준 과업의 확인된 완료 시각도 사용한다", () => {
  const other = { ...task("b1", "B", "REVIEW"), remaining_percent: 0 };
  const second = task("r2", "A", "REVIEW", 2);
  const i = input([other, second], { now: iso(5), completedTaskEnds: { b1: iso(1) }, windows: [window(6), window(13)] });
  for (const anchor of [null, "b1", "absent"]) {
    const result = schedule({ ...i, tasks: [other, { ...second, review_anchor_task_id: anchor }] });
    expect(result.blocks).toEqual([]);
    expect(result.unplaced).toEqual([{ task_id: "r2", reason: "PREREQUISITE" }]);
  }
  const history = { ...i, tasks: [{ ...second, review_anchor_task_id: "r1" }], completedTaskEnds: { r1: iso(5) } };
  expect(daysOf(history, "r2")).toEqual([13]);
});
it("선행 1차가 없는 2차는 다른 과목의 핵심 자리를 잡지 않는다", () => {
  const laterCourse = { ...course, course_id: "later", exam_date: "2026-12-22" };
  const second = task("r2", "A", "REVIEW", 2);
  const core = { ...learn, course_id: laterCourse.course_id };
  const result = schedule(input([second, core], { courses: [course, laterCourse], windows: [window(6, "10:10")] }));
  expect(result.blocks.map((b) => b.task_id)).toEqual(["learn"]);
  expect(result.unplaced).toEqual([{ task_id: "r2", reason: "PREREQUISITE" }]);
});
it("부분 완료한 1차는 실제 남은 조각을 모두 배정해야 같은 단원 2차가 열린다", () => {
  const second = task("r2", "A", "REVIEW", 2);
  const i = input([{ ...learn, remaining_percent: 0 }, { ...first, remaining_percent: 30 }, second], {
    now: iso(3), completedTaskEnds: { learn: iso(1), r1: iso(2) }, estimatedMinutes: { r1: 18, r2: 9 },
    windows: [window(5, "10:10"), window(6, "10:10"), window(11, "10:10")],
  });
  expect(daysOf(i, "r1")).toEqual([5, 6]);
  expect(daysOf(i, "r2")).toEqual([11]);
  const result = schedule({ ...i, windows: [window(6, "10:10")] });
  expect(result.blocks).toEqual([]);
  expect(result.unplaced).toContainEqual({ task_id: "r2", reason: "PREREQUISITE" });
});
it("두 복습의 중요도와 양보 비용이 같으면 더 이른 목표일의 단원이 겹친 자리를 쓴다", () => {
  const b = { ...task("lb", "B", "LEARN"), remaining_percent: 0 };
  const rb = task("rb", "B", "REVIEW", 1, "lb");
  const i = input([b, { ...learn, remaining_percent: 0 }, rb, first], {
    now: iso(6), completedTaskEnds: { lb: "2026-11-30T10:00:00+09:00", learn: "2026-11-29T10:00:00+09:00" },
    windows: [window(6, "10:10"), window(8, "10:10")] });
  expect(daysOf(i, "r1")).toEqual([6]);
  expect(daysOf(i, "rb")).toEqual([8]);
});

it("복습 목표일을 개선해도 다른 HIGH 과목의 유일한 첫 복습을 빼지 않는다", () => {
  const x = { ...course, priority_level: "HIGH" as const };
  const y = { ...x, course_id: "y" };
  const b = { ...task("lb", "B", "LEARN"), course_id: "y", remaining_percent: 0 };
  const previous = { ...task("prev", "B", "REVIEW"), course_id: "y", remaining_percent: 0 };
  const extra = { ...task("again", "B", "REVIEW", 2, "prev"), course_id: "y" };
  const i = input([{ ...learn, remaining_percent: 0 }, b, previous, first, extra], {
    courses: [x, y], completedTaskEnds: { learn: iso(4), lb: iso(1), prev: "2026-11-22T10:00:00+09:00" },
    now: iso(8), windows: [window(8, "10:10")],
  });
  expect(schedule(i).blocks.map(b => b.task_id)).toEqual(["r1"]);
});
