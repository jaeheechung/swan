import type { Task } from "@swan/contracts";
import { describe, expect, it } from "vitest";
import { completedTaskEnds, completedUnitIds, remainingEstimate } from "./plan-math";

describe("remainingEstimate (구현 가정: 선형 비례)", () => {
  it("처음 블록을 70% 수행하고 종료 → 60분 × 30% = 18분 (§10.1)", () => {
    expect(remainingEstimate(60, 30)).toBe(18);
  });
  it("잔여 30%인 블록을 이어서 50% 수행 → 60분 × 15% = 9분", () => {
    expect(remainingEstimate(60, 15)).toBe(9);
  });
  it("작은 잔여는 최소 1분, 잔여 0(완료)은 0분", () => {
    expect(remainingEstimate(60, 0.0001)).toBe(1);
    expect(remainingEstimate(60, 0)).toBe(0);
    expect(remainingEstimate(45, 100)).toBe(45);
  });
});

describe("completedUnitIds", () => {
  const t = (id: string, activity: Task["activity"], remaining: number, unit: string): Task => ({
    task_id: id,
    series_id: `s-${id}`,
    course_id: "c1",
    activity,
    round_no: 1,
    tier: "CORE",
    required_unit_ids: [],
    review_anchor_task_id: null,
    remaining_percent: remaining,
    resume_note: null,
    items: [{ item_id: `i-${id}`, task_id: id, scope_ref: { kind: "UNIT", id: unit }, order: 0 }],
  });

  it("잔여율 0인 LEARN 블록의 단원만 학습 완료로 본다 (0% 응답·부분 수행·복습은 아님)", () => {
    expect(completedUnitIds([t("a", "LEARN", 0, "u1"), t("b", "LEARN", 30, "u2"), t("c", "LEARN", 100, "u3"), t("d", "REVIEW", 0, "u4")])).toEqual(["u1"]);
  });
});

describe("completedUnitIds — 첫 학습 조각·보강 학습 (#96)", () => {
  type Scope = { kind: "UNIT" | "QUESTION"; id: string };
  const t = (id: string, activity: Task["activity"], remaining: number, scopes: Scope[]): Task => ({
    task_id: id,
    series_id: `s-${id}`,
    course_id: "c1",
    activity,
    round_no: 1,
    tier: "CORE",
    required_unit_ids: [],
    review_anchor_task_id: null,
    remaining_percent: remaining,
    resume_note: null,
    items: scopes.map((scope_ref, i) => ({ item_id: `i-${id}-${i}`, task_id: id, scope_ref, order: i })),
  });
  const U = (id: string): Scope => ({ kind: "UNIT", id });

  it("두 단원에 걸친 LEARN을 끝내면 두 단원 모두 완료", () => {
    expect(completedUnitIds([t("a", "LEARN", 0, [U("u1"), U("u2")])])).toEqual(["u1", "u2"]);
  });

  it("첫 학습이 두 블록(A1·A2)으로 나뉘면 A1 100%·A2 70%로는 단원 미완료, A2의 잔여까지 끝내야 완료 (#96 인계)", () => {
    const a1 = t("a1", "LEARN", 0, [U("u1")]);
    const a2 = t("a2", "LEARN", 30, [U("u1")]);
    expect(completedUnitIds([a1, a2])).toEqual([]);
    expect(completedUnitIds([a1, { ...a2, remaining_percent: 0 }])).toEqual(["u1"]);
  });

  it("구현 가정: 추가 요청(F09)으로 만든 LEARN은 보강 — 끝내지 않아도 단원은 완료", () => {
    const base = t("a", "LEARN", 0, [U("u1")]);
    const extra = t("extra", "LEARN", 100, [U("u1")]);
    expect(completedUnitIds([base, extra], new Set(["extra"]))).toEqual(["u1"]);
    // 표시가 없으면 같은 단원의 첫 학습 조각으로 봄 → 둘 다 끝나야 완료
    expect(completedUnitIds([base, extra])).toEqual([]);
  });

  it("구현 가정: 그 단원을 덮는 LEARN이 추가 요청 것뿐이면 그것으로 판단", () => {
    expect(completedUnitIds([t("extra", "LEARN", 0, [U("u1")])], new Set(["extra"]))).toEqual(["u1"]);
  });

  it("2회독 이상의 LEARN은 다시 읽기라 첫 학습 완료 판단에 쓰지 않는다", () => {
    const first = t("a", "LEARN", 0, [U("u1")]);
    const second = { ...t("a2", "LEARN", 100, [U("u1")]), series_id: first.series_id, round_no: 2 };
    expect(completedUnitIds([second, first])).toEqual(["u1"]);
  });

  it("두 단원에 걸친 학습과 한 단원 학습이 섞이면 단원마다 따로 판단, 문제 범위는 무시", () => {
    // ab: u1·u2, b2: u2만. ab만 끝내면 u1 완료, u2는 b2가 남아 미완료
    const ab = t("ab", "LEARN", 0, [U("u1"), U("u2"), { kind: "QUESTION", id: "q1" }]);
    const b2 = t("b2", "LEARN", 50, [U("u2")]);
    expect(completedUnitIds([ab, b2])).toEqual(["u1"]);
  });
});

describe("completedTaskEnds (#96 · 설계 정리 D2)", () => {
  const t = (id: string, activity: Task["activity"], remaining: number): Task => ({
    task_id: id,
    series_id: `s-${id}`,
    course_id: "c1",
    activity,
    round_no: 1,
    tier: "CORE",
    required_unit_ids: [],
    review_anchor_task_id: null,
    remaining_percent: remaining,
    resume_note: null,
    items: [{ item_id: `i-${id}`, task_id: id, scope_ref: { kind: "UNIT", id: "u1" }, order: 0 }],
  });
  const T1 = "2026-12-01T10:00:00.000Z";
  const T2 = "2026-12-03T15:30:00.000Z";

  it("잔여 0인 학습·인출·복습의 완료 시각을 task_id로 담는다 (1차 복습 완료 시각은 2차 목표일 계산에 쓰임)", () => {
    const tasks = [t("l", "LEARN", 0), t("r", "RECALL", 0), t("v", "REVIEW", 0)];
    expect(completedTaskEnds(tasks, [{ task_id: "l", completed_at: T1 }, { task_id: "v", completed_at: T2 }, { task_id: "r", completed_at: T2 }])).toEqual({
      l: T1,
      r: T2,
      v: T2,
    });
  });

  it("처음 블록을 70% 수행하고 종료 → 잔여 30%라 완료 시각 없음, 계획에 없는 Task의 기록도 무시", () => {
    expect(completedTaskEnds([t("a", "LEARN", 30)], [{ task_id: "a", completed_at: T1 }, { task_id: "gone", completed_at: T2 }])).toEqual({});
  });

  it("구현 가정: 잔여 0인데 완료 기록이 없으면 시각을 지어내지 않는다", () => {
    expect(completedTaskEnds([t("a", "LEARN", 0)], [])).toEqual({});
  });
});
