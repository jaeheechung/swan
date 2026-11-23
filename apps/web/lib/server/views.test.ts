import type { PlanData, Task } from "@swan/contracts";
import { describe, expect, it } from "vitest";
import { buildOverview, buildScheduleView, countTasks, createUnitResolver, describeAddedTasks, type OverviewCourse, reviewStatusOf, scopeLabels, summarizeTasks } from "./views";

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

describe("S03 과목 → 대단원 → 중단원 → 활동 묶음 (F12, #104)", () => {
  // ch1{u1(1), u2(2)}, ch2{u3(1)}, 빈 ch3 / 다른 과목 c2의 ch9{u9}
  // 입력 순서를 일부러 섞어 display_order·대단원 순 정렬을 확인
  const qItem = (taskId: string, qid: string, order: number) => ({ item_id: `i-${taskId}-${qid}`, task_id: taskId, scope_ref: { kind: "QUESTION" as const, id: qid }, order });
  const uItem = (taskId: string, uid: string, order: number) => ({ item_id: `i-${taskId}-${uid}`, task_id: taskId, scope_ref: { kind: "UNIT" as const, id: uid }, order });
  const grouped: PlanData = {
    courses: [
      { course_id: "c1", name: "금융공학", exam_date: "2026-12-10", priority_level: "HIGH" },
      { course_id: "c2", name: "회계", exam_date: "2026-12-12", priority_level: "NORMAL" },
    ],
    chapters: [
      { chapter_id: "ch1", course_id: "c1", name: "Ch.3 파생상품" },
      { chapter_id: "ch2", course_id: "c1", name: "Ch.4 채권" },
      { chapter_id: "ch3", course_id: "c1", name: "Ch.5 빈 대단원" },
      { chapter_id: "ch9", course_id: "c2", name: "회계 1장" },
    ],
    units: [
      { unit_id: "u3", chapter_id: "ch2", name: "듀레이션", display_order: 1 },
      { unit_id: "u2", chapter_id: "ch1", name: "블랙숄즈", display_order: 2 },
      { unit_id: "u1", chapter_id: "ch1", name: "바이노미얼 모델", display_order: 1 },
      { unit_id: "u9", chapter_id: "ch9", name: "재무상태표", display_order: 1 },
    ],
    problemSets: [{ problem_set_id: "ps1", course_id: "c1", label: "2025년 기출", question_range_raw: "3-9" }],
    questions: [
      { question_id: "q3", problem_set_id: "ps1", label: "3", unit_ids: ["u1"] },
      { question_id: "q5", problem_set_id: "ps1", label: "5", unit_ids: ["u2", "u1"] },
      { question_id: "q9", problem_set_id: "ps1", label: "9", unit_ids: ["u3", "u1"] },
    ],
    tasks: [
      task("learn-u1", { items: [uItem("learn-u1", "u1", 0)] }),
      task("recall-u1", { activity: "RECALL", items: [qItem("recall-u1", "q3", 0)] }),
      task("learn-u2", { remaining_percent: 40, resume_note: "블랙숄즈 d2 유도까지", items: [uItem("learn-u2", "u2", 0)] }),
      // 여러 중단원에 걸침: u2가 먼저 나오지만 대표는 u1 (대단원 순 → display_order), ch2의 u3까지
      task("multi", { activity: "RECALL", items: [uItem("multi", "u2", 0), qItem("multi", "q9", 1), qItem("multi", "q5", 2)] }),
      task("review-u3", { activity: "REVIEW", items: [uItem("review-u3", "u3", 0)] }),
      // 중단원을 찾을 수 없음 (없는 단원 / 다른 과목 단원 / 선행 조건만 있음)
      task("orphan", { activity: "REVIEW", items: [uItem("orphan", "u-gone", 0)] }),
      task("cross", { items: [uItem("cross", "u9", 0)], required_unit_ids: ["u1"] }),
      task("acc", { course_id: "c2", items: [uItem("acc", "u9", 0)] }),
    ],
  };
  const gMeta = grouped.tasks.map((t) => ({ task_id: t.task_id, estimated_minutes: 60, instruction_text: `지침 ${t.task_id}`, rationale: null }));
  const build = () =>
    buildOverview({
      now: NOW,
      plan: grouped,
      meta: gMeta,
      blocks: [
        blk("b0", "recall-u1", "08:00", "09:00"),
        blk("b1", "recall-u1", "11:00", "12:00", 1),
        blk("b2", "recall-u1", "12:00", "12:30", 2),
      ],
      holds: [{ task_id: "learn-u2", reason: "NO_CAPACITY", computed_at: NOW }],
      activeSeconds: { "learn-u2": 1200 },
    });
  const c1 = () => build().courses[0]!;
  const unit = (course: OverviewCourse, id: string) => course.chapters.flatMap((c) => c.units).find((u) => u.unit_id === id)!;
  const unitTasks = (course: OverviewCourse, id: string) => unit(course, id).activities.flatMap((a) => a.tasks);
  const allPlaced = (course: OverviewCourse) => [...course.chapters.flatMap((c) => c.units.flatMap((u) => u.activities.flatMap((a) => a.tasks))), ...course.unassigned];

  it("S03 F12: 한 중단원의 학습과 인출이 같은 중단원 아래에 보인다 — 과목 → 대단원 → 중단원 → 활동", () => {
    const course = c1();
    expect(course.chapters.map((c) => c.chapter_id)).toEqual(["ch1", "ch2", "ch3"]);
    expect(course.chapters[0]!.units.map((u) => u.unit_id)).toEqual(["u1", "u2"]);
    const u1 = unit(course, "u1");
    expect(u1).toMatchObject({ name: "바이노미얼 모델", display_order: 1 });
    expect(u1.activities.map((a) => a.activity)).toEqual(["LEARN", "RECALL", "REVIEW"]);
    expect(u1.activities[0]!.tasks.map((t) => t.task_id)).toEqual(["learn-u1"]);
    expect(u1.activities[1]!.tasks.map((t) => t.task_id)).toEqual(["recall-u1", "multi"]);
    expect(u1.activities[2]!.tasks).toEqual([]);
  });

  it("하나의 과업이 여러 실행 블록으로 분할 — 중단원·대단원·과목 집계에서 한 번만 집계된다", () => {
    const course = c1();
    const recall = unitTasks(course, "u1").filter((t) => t.task_id === "recall-u1");
    expect(recall).toHaveLength(1);
    expect(recall[0]).toMatchObject({ future_block_count: 2, next_block_start: "2026-12-01T11:00:00.000Z" });
    expect(unit(course, "u1").counts.tasks).toBe(3);
    expect(course.chapters[0]!.counts.tasks).toBe(4);
    expect(course.counts.tasks).toBe(7);
    expect(allPlaced(course).filter((t) => t.task_id === "recall-u1")).toHaveLength(1);
  });

  it("여러 중단원에 걸친 과업은 대표 중단원(첫 중단원)에만 놓이고, unit_ids에 걸친 중단원 전체가 담긴다", () => {
    const course = c1();
    const placed = allPlaced(course).filter((t) => t.task_id === "multi");
    expect(placed).toHaveLength(1);
    expect(placed[0]!.unit_ids).toEqual(["u1", "u2", "u3"]);
    expect(unitTasks(course, "u1").map((t) => t.task_id)).toContain("multi");
    expect(unitTasks(course, "u2").map((t) => t.task_id)).not.toContain("multi");
    expect(unitTasks(course, "u3").map((t) => t.task_id)).not.toContain("multi");
  });

  it("미완료 과업을 보류 — 중단원 아래에서도 잔여율·메모·보류 사유가 기존처럼 보인다", () => {
    const t = unitTasks(c1(), "u2").find((x) => x.task_id === "learn-u2")!;
    expect(t).toMatchObject({
      remaining_percent: 40,
      completion_percent: 60,
      resume_note: "블랙숄즈 d2 유도까지",
      hold: { reason: "NO_CAPACITY" },
      is_partially_done: true,
      is_completed: false,
      active_seconds: 1200,
      scope_labels: ["블랙숄즈"],
    });
    expect(unit(c1(), "u2").counts).toEqual({ tasks: 1, completed: 0, partially_done: 1, on_hold: 1 });
  });

  it("중단원을 찾을 수 없는 과업(없는 단원·다른 과목 단원·선행 조건만)은 unassigned에 남고 과목 집계에 포함된다", () => {
    const course = c1();
    expect(course.unassigned.map((t) => [t.task_id, t.unit_ids])).toEqual([
      ["cross", []],
      ["orphan", []],
    ]);
    expect(course.counts.tasks).toBe(7);
    const c2 = build().courses[1]!;
    expect(c2.chapters.map((c) => c.chapter_id)).toEqual(["ch9"]);
    expect(unitTasks(c2, "u9").map((t) => t.task_id)).toEqual(["acc"]);
    expect(c2.unassigned).toEqual([]);
  });

  it("과업 없는 대단원·중단원도 빈 목록과 0 집계로 포함된다", () => {
    const ch3 = c1().chapters[2]!;
    expect(ch3).toMatchObject({ chapter_id: "ch3", name: "Ch.5 빈 대단원", units: [], counts: { tasks: 0, completed: 0, partially_done: 0, on_hold: 0 } });
    const u3 = unit(c1(), "u3");
    expect(u3.activities.map((a) => a.tasks.map((t) => t.task_id))).toEqual([[], [], ["review-u3"]]);
  });

  it("집계는 더해진다 — 중단원 합 = 대단원, 대단원 합 + unassigned = 과목, 모든 과업이 정확히 한 번 놓임", () => {
    const sum = (xs: { tasks: number; completed: number; partially_done: number; on_hold: number }[]) =>
      xs.reduce((a, b) => ({ tasks: a.tasks + b.tasks, completed: a.completed + b.completed, partially_done: a.partially_done + b.partially_done, on_hold: a.on_hold + b.on_hold }), countTasks([]));
    for (const course of build().courses) {
      for (const ch of course.chapters) expect(ch.counts).toEqual(sum(ch.units.map((u) => u.counts)));
      expect(course.counts).toEqual(sum([...course.chapters.map((c) => c.counts), countTasks(course.unassigned)]));
      const ids = allPlaced(course).map((t) => t.task_id).sort();
      expect(ids).toEqual(grouped.tasks.filter((t) => t.course_id === course.course_id).map((t) => t.task_id).sort());
      // 기존 과목 → 활동 묶음은 그대로
      expect(course.activities.flatMap((a) => a.tasks.map((t) => t.task_id)).sort()).toEqual(ids);
    }
  });

  it("createUnitResolver: UNIT ∪ 문항 unit_ids, 중복 제거, 대단원 순 → display_order → 입력 순, 다른 과목·없는 단원은 버림", () => {
    const resolve = createUnitResolver(grouped);
    const byId = (id: string) => grouped.tasks.find((t) => t.task_id === id)!;
    expect(resolve(byId("multi"))).toEqual(["u1", "u2", "u3"]);
    expect(resolve(byId("recall-u1"))).toEqual(["u1"]);
    expect(resolve(byId("cross"))).toEqual([]);
    expect(resolve(byId("orphan"))).toEqual([]);
    expect(resolve(byId("acc"))).toEqual(["u9"]);
    // display_order가 같으면 입력 순
    const tie = createUnitResolver({
      chapters: [{ chapter_id: "ch1", course_id: "c1", name: "A" }],
      units: [
        { unit_id: "b", chapter_id: "ch1", name: "B", display_order: 1 },
        { unit_id: "a", chapter_id: "ch1", name: "A", display_order: 1 },
      ],
      questions: [],
    });
    expect(tie(task("t", { items: [uItem("t", "a", 0), uItem("t", "b", 1), uItem("t", "a", 2)] }))).toEqual(["b", "a"]);
  });
});
