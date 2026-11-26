import type { PlanData, Task } from "@swan/contracts";
import { describe, expect, it } from "vitest";
import { buildOverview, buildScheduleView, describeAddedTasks, reviewStatusOf, scopeLabels, summarizeTasks } from "./views";

const task = (id: string, extra: Partial<Task> = {}): Task => ({
  task_id: id,
  series_id: `s-${id}`,
  course_id: "c1",
  activity: "LEARN",
  round_no: 1,
  tier: "CORE",
  required_unit_ids: [],
  review_anchor_task_id: null,
  remaining_percent: 100,
  resume_note: null,
  items: [{ item_id: `i-${id}`, task_id: id, scope_ref: { kind: "UNIT", id: "u1" }, order: 0 }],
  ...extra,
});

const plan: PlanData = {
  courses: [{ course_id: "c1", name: "금융공학", exam_date: "2026-12-10", priority_level: "HIGH" }],
  chapters: [{ chapter_id: "ch1", course_id: "c1", name: "Ch.3 파생상품" }],
  units: [{ unit_id: "u1", chapter_id: "ch1", name: "바이노미얼 모델", display_order: 1 }],
  problemSets: [{ problem_set_id: "ps1", course_id: "c1", label: "2025년 기출", question_range_raw: "3-5" }],
  questions: [
    { question_id: "q3", problem_set_id: "ps1", label: "3", unit_ids: ["u1"] },
    { question_id: "q5", problem_set_id: "ps1", label: "5", unit_ids: ["u1"] },
  ],
  tasks: [
    task("done", { remaining_percent: 0 }),
    task("partial-hold", { remaining_percent: 30, resume_note: "5번 마지막 계산" }),
    task("split", {
      activity: "RECALL",
      items: [
        { item_id: "i-q5", task_id: "split", scope_ref: { kind: "QUESTION", id: "q5" }, order: 1 },
        { item_id: "i-q3", task_id: "split", scope_ref: { kind: "QUESTION", id: "q3" }, order: 0 },
      ],
    }),
  ],
};
const meta = plan.tasks.map((t) => ({ task_id: t.task_id, estimated_minutes: 60, instruction_text: `지침 ${t.task_id}`, rationale: null }));
const blk = (id: string, taskId: string, s: string, e: string, split = 0) => ({
  block_id: id,
  task_id: taskId,
  start: `2026-12-01T${s}:00.000Z`,
  end: `2026-12-01T${e}:00.000Z`,
  split_index: split,
});
const NOW = "2026-12-01T10:00:00.000Z";

describe("화면 조회 모델", () => {
  it("범위는 ID가 아니라 단원명·'자료 라벨 문항번호'로, TaskItem 순서대로 보여준다", () => {
    expect(scopeLabels(plan.tasks[2]!, plan)).toEqual(["2025년 기출 3번", "2025년 기출 5번"]);
    expect(scopeLabels(plan.tasks[0]!, plan)).toEqual(["바이노미얼 모델"]);
  });

  it("S02: 배정을 시각순으로, 지난 배정은 is_past로 표시하고 Task 요약을 붙인다", () => {
    const v = buildScheduleView({
      now: NOW,
      plan,
      meta,
      availability: [],
      blocks: [blk("b2", "split", "11:00", "12:00", 1), blk("b1", "split", "09:00", "10:00", 0)],
      holds: [{ task_id: "partial-hold", reason: "NO_CAPACITY", computed_at: NOW }],
      marks: [],
    });
    expect(v.blocks.map((b) => [b.block_id, b.is_past])).toEqual([["b1", true], ["b2", false]]);
    expect(v.blocks[0]!.task).toMatchObject({ course_name: "금융공학", activity: "RECALL", instruction_text: "지침 split" });
    expect(v.holds[0]!.task).toMatchObject({ remaining_percent: 30, resume_note: "5번 마지막 계산" });
  });

  it("S03: 부분 수행과 보류 후보가 동시에 표시되고, 여러 배정으로 나뉜 과업은 한 번만 집계된다", () => {
    const o = buildOverview({
      now: NOW,
      plan,
      meta,
      blocks: [blk("b0", "split", "08:00", "09:00"), blk("b1", "split", "11:00", "12:00", 1), blk("b2", "split", "12:00", "12:30", 2)],
      holds: [{ task_id: "partial-hold", reason: "NO_CAPACITY", computed_at: NOW }],
      activeSeconds: { "partial-hold": 2700 },
    });
    const course = o.courses[0]!;
    expect(course.counts).toEqual({ tasks: 3, completed: 1, partially_done: 1, on_hold: 1 });
    expect(course.activities.map((a) => a.activity)).toEqual(["LEARN", "RECALL", "REVIEW"]);

    const learn = course.activities[0]!.tasks;
    const ph = learn.find((t) => t.task_id === "partial-hold")!;
    expect(ph).toMatchObject({ is_completed: false, is_partially_done: true, hold: { reason: "NO_CAPACITY" }, completion_percent: 70, active_seconds: 2700 });
    expect(learn.find((t) => t.task_id === "done")).toMatchObject({ is_completed: true, is_partially_done: false, hold: null, completion_percent: 100 });

    const recall = course.activities[1]!.tasks;
    expect(recall).toHaveLength(1);
    expect(recall[0]).toMatchObject({ future_block_count: 2, next_block_start: "2026-12-01T11:00:00.000Z", is_partially_done: false });
  });

  it("describeAddedTasks: 배정·보류 후보·둘 다 아님을 구분하고 task_ids 순서를 지킨다, 사라진 ID는 건너뛴다", () => {
    const v = buildScheduleView({
      now: NOW,
      plan,
      meta,
      availability: [],
      blocks: [blk("b2", "split", "11:00", "12:00", 1), blk("b1", "split", "09:00", "10:00", 0)],
      holds: [{ task_id: "partial-hold", reason: "PREREQUISITE", computed_at: NOW }],
      marks: [],
    });
    const added = describeAddedTasks(["partial-hold", "gone", "done", "split"], v, summarizeTasks(plan, meta));
    expect(added.map((a) => [a.task.task_id, a.placement, a.hold_reason])).toEqual([
      ["partial-hold", "HELD", "PREREQUISITE"],
      ["done", "NONE", null],
      ["split", "SCHEDULED", null],
    ]);
    expect(added[0]!.blocks).toEqual([]);
    expect(added[2]!.blocks).toEqual([
      { block_id: "b1", start: "2026-12-01T09:00:00.000Z", end: "2026-12-01T10:00:00.000Z", is_past: true },
      { block_id: "b2", start: "2026-12-01T11:00:00.000Z", end: "2026-12-01T12:00:00.000Z", is_past: false },
    ]);
    expect(added[2]!.task).toMatchObject({ instruction_text: "지침 split", activity: "RECALL" });
  });

  it("reviewStatusOf: 기록 없음 → UNRECORDED, [0] → CONFIRMED_ZERO, [0, 0] → CONFIRMED_ZERO, [0, 30] → RECORDED, [70] → RECORDED", () => {
    expect(reviewStatusOf([])).toBe("UNRECORDED");
    expect(reviewStatusOf([0])).toBe("CONFIRMED_ZERO");
    expect(reviewStatusOf([0, 0])).toBe("CONFIRMED_ZERO");
    expect(reviewStatusOf([0, 30])).toBe("RECORDED");
    expect(reviewStatusOf([70])).toBe("RECORDED");
  });

  it("buildScheduleView: 앞으로의·진행 중 배정은 review_status null, 지난 배정은 그 배정의 기록으로만 판정 (다른 배정의 기록은 영향 없음)", () => {
    const v = buildScheduleView({
      now: NOW,
      plan,
      meta,
      availability: [],
      blocks: [
        blk("p-none", "split", "06:00", "07:00"),
        blk("p-zero", "split", "07:00", "08:00", 1),
        blk("p-mixed", "split", "08:00", "09:00", 2),
        blk("p-end-now", "partial-hold", "09:00", "10:00"), // end = now → 지난 배정
        blk("running", "partial-hold", "09:30", "10:30", 1), // 진행 중 구간
        blk("future", "split", "11:00", "12:00", 3),
      ],
      holds: [],
      marks: [
        { block_id: "p-zero", progress_percent: 0 },
        { block_id: "p-mixed", progress_percent: 0 },
        { block_id: "p-mixed", progress_percent: 40 },
        { block_id: "p-end-now", progress_percent: 70 },
        // 앞으로의 배정에 연결된 기록(타이머 없이 미리 낸 수행률)이 있어도 아직 정리 대상이 아님
        { block_id: "future", progress_percent: 50 },
        // 없는 배정(지워진 배정)을 가리키는 표시는 무시
        { block_id: "gone", progress_percent: 0 },
      ],
    });
    expect(Object.fromEntries(v.blocks.map((b) => [b.block_id, b.review_status]))).toEqual({
      "p-none": "UNRECORDED",
      "p-zero": "CONFIRMED_ZERO",
      "p-mixed": "RECORDED",
      "p-end-now": "RECORDED",
      running: null,
      future: null,
    });
  });
});
