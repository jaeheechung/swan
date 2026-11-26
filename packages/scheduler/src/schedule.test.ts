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
});

describe("한국 시각 시험일 마감", () => {
  const input = {
    now: "2026-12-09T23:50:00+09:00", courses: [course], tasks: [learn],
    estimatedMinutes: { learn1: 1 }, completedUnitIds: [],
  };

  // 현재 여유시간 정책에서 1분 과업은 2분을 차지한다. 첫 1분을 배정하고 마지막 1분의 경계를 검사한다.
  const firstMinute = { start: "2026-12-09T23:55:00+09:00", end: "2026-12-09T23:56:00+09:00" };

  it("전날 23:59에 마지막 조각을 시작해 시험일 00:00에 끝낼 수 있다", () => {
    const result = schedule({ ...input, windows: [
      firstMinute, { start: "2026-12-09T23:59:00+09:00", end: "2026-12-10T00:10:00+09:00" },
    ] });
    expect(result.unplaced).toEqual([]);
    expect(result.blocks[1]).toMatchObject({ start: "2026-12-09T14:59:00.000Z", end: "2026-12-09T15:00:00.000Z" });
  });

  it.each(["00:00", "08:59"])("시험일 %s에 남은 조각을 배정할 수 없으면 과업 전체를 보류한다", (time) => {
    const result = schedule({ ...input, windows: [
      firstMinute, { start: `2026-12-10T${time}:00+09:00`, end: "2026-12-10T09:10:00+09:00" },
    ] });
    expect(result).toEqual({ blocks: [], unplaced: [{ task_id: learn.task_id, reason: "NO_CAPACITY" }] });
  });
});
