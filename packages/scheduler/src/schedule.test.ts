import { describe, expect, it } from "vitest";
import { Course, Task } from "@swan/contracts";
import { MAX_BLOCK_MINUTES, schedule } from "./index";

const course = Course.parse({ course_id: "c1", name: "금융공학", exam_date: "2026-12-10" });
const learn = Task.parse({
  task_id: "learn1", series_id: "s-learn", course_id: "c1", activity: "LEARN", round_no: 1, tier: "CORE",
  required_unit_ids: [],
  items: [{ item_id: "i1", task_id: "learn1", scope_ref: { kind: "UNIT", id: "u1" }, order: 0 }],
});
const recall = Task.parse({
  task_id: "recall1", series_id: "s-recall", course_id: "c1", activity: "RECALL", round_no: 1, tier: "CORE",
  required_unit_ids: ["u1"],
  items: [{ item_id: "i2", task_id: "recall1", scope_ref: { kind: "QUESTION", id: "q5" }, order: 0 }],
});

describe("baseline scheduler", () => {
  const window = (start: string, end: string) => ({
    start: `2026-12-01T${start}:00.000Z`, end: `2026-12-01T${end}:00.000Z`,
  });
  const allocate = (minutes: number, windows: ReturnType<typeof window>[]) => schedule({
    now: "2026-12-01T00:00:00Z", courses: [course], tasks: [learn], completedUnitIds: [],
    estimatedMinutes: { learn1: minutes }, windows,
  });

  it("60분 과업은 60분 창에 들어가고 시작 시각은 자유다", () => {
    const slot = window("19:03", "20:03");
    expect(allocate(60, [slot])).toEqual({
      blocks: [{ task_id: learn.task_id, ...slot, split_index: 0 }], unplaced: [],
    });
  });

  it("잔여 18분은 맞닿은 가용 구간에 19:03부터 20분 배정한다", () => {
    const result = allocate(18, [window("19:08", "19:23"), window("19:03", "19:08")]);
    expect(result.blocks).toEqual([{ task_id: learn.task_id, ...window("19:03", "19:23"), split_index: 0 }]);
  });

  it("공백을 건너 분할할 때 각 조각을 10분 단위로 배정한다", () => {
    const result = allocate(69, [window("19:03", "20:08"), window("20:20", "20:31")]);
    expect(result.blocks).toEqual([
      { task_id: learn.task_id, ...window("19:03", "20:03"), split_index: 0 },
      { task_id: learn.task_id, ...window("20:20", "20:30"), split_index: 1 },
    ]);
  });

  it("10분 미만으로 흩어진 여유만 남으면 일부 조각도 확정하지 않는다", () => {
    const result = allocate(18, [window("19:00", "19:15"), window("19:20", "19:29")]);
    expect(result).toEqual({ blocks: [], unplaced: [{ task_id: learn.task_id, reason: "NO_CAPACITY" }] });
  });

  it("계획 블록은 60분을 넘지 않고, 선행학습 후 인출이 배치된다", () => {
    const r = schedule({
      now: "2026-12-01T00:00:00Z",
      courses: [course],
      tasks: [recall, learn],
      estimatedMinutes: { learn1: 90, recall1: 30 },
      completedUnitIds: [],
      windows: [{ start: "2026-12-01T09:00:00Z", end: "2026-12-01T13:00:00Z" }],
    });
    expect(r.unplaced).toEqual([]);
    for (const b of r.blocks) {
      expect((new Date(b.end).getTime() - new Date(b.start).getTime()) / 60000).toBeLessThanOrEqual(MAX_BLOCK_MINUTES);
    }
  });

  it("완료된 블록(잔여 0)은 다시 배정하지 않는다", () => {
    const done = { ...learn, remaining_percent: 0 };
    const r = schedule({
      now: "2026-12-01T00:00:00Z", courses: [course], tasks: [done], estimatedMinutes: {}, completedUnitIds: ["u1"],
      windows: [{ start: "2026-12-01T09:00:00Z", end: "2026-12-01T10:00:00Z" }],
    });
    expect(r.blocks).toEqual([]);
  });

  it("이미 지난 시간 구간은 쓰지 않고, 부족하면 보류 후보로 반환", () => {
    const r = schedule({
      now: "2026-12-01T09:50:00Z", courses: [course], tasks: [learn], estimatedMinutes: { learn1: 60 }, completedUnitIds: [],
      windows: [{ start: "2026-12-01T09:00:00Z", end: "2026-12-01T10:00:00Z" }],
    });
    expect(r.unplaced).toEqual([{ task_id: "learn1", reason: "NO_CAPACITY" }]);
  });
});

describe("한국 시각 시험일 마감", () => {
  const input = {
    now: "2026-12-09T23:30:00+09:00", courses: [course], tasks: [learn],
    estimatedMinutes: { learn1: 18 }, completedUnitIds: [],
  };

  // 잔여 18분의 배정 길이는 20분. 첫 10분을 배정하고 마지막 구간의 자정 경계를 검사한다.
  const firstWindow = { start: "2026-12-09T23:30:00+09:00", end: "2026-12-09T23:40:00+09:00" };

  it("전날 23:59를 포함한 마지막 10분을 시험일 00:00에 끝낼 수 있다", () => {
    const result = schedule({ ...input, windows: [
      firstWindow, { start: "2026-12-09T23:50:00+09:00", end: "2026-12-10T00:10:00+09:00" },
    ] });
    expect(result.unplaced).toEqual([]);
    expect(result.blocks[1]).toMatchObject({ start: "2026-12-09T14:50:00.000Z", end: "2026-12-09T15:00:00.000Z" });
  });

  it.each(["2026-12-09T23:51", "2026-12-10T00:00", "2026-12-10T08:59"])("%s부터는 자정 전 10분이 남지 않아 과업 전체를 보류한다", (start) => {
    const result = schedule({ ...input, windows: [
      firstWindow, { start: `${start}:00+09:00`, end: "2026-12-10T09:10:00+09:00" },
    ] });
    expect(result).toEqual({ blocks: [], unplaced: [{ task_id: learn.task_id, reason: "NO_CAPACITY" }] });
  });
});
