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

  it("unitCompletedAt을 줘도 배치 결과는 같다 (#96, 아직 배치에 쓰지 않음)", () => {
    const base = {
      now: "2026-12-01T00:00:00Z",
      courses: [course],
      tasks: [recall, { ...learn, remaining_percent: 0 }],
      estimatedMinutes: { recall1: 30 },
      completedUnitIds: ["u1"],
      windows: [{ start: "2026-12-01T09:00:00Z", end: "2026-12-01T13:00:00Z" }],
    };
    const without = schedule(base);
    // now보다 늦은 완료 시각도 그대로 받는다 (서버 시계 기준)
    const withTimes = schedule({ ...base, unitCompletedAt: { u1: "2026-12-02T00:00:00.000Z" } });
    expect(withTimes).toEqual(without);
    expect(without.blocks.map((b) => b.task_id)).toEqual(["recall1"]);
  });
});
