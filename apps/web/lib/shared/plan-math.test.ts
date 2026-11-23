import type { Task } from "@swan/contracts";
import { describe, expect, it } from "vitest";
import { completedUnitIds, remainingEstimate, subtractIntervals, unitCompletedAt } from "./plan-math";

const w = (s: string, e: string) => ({ start: `2026-12-01T${s}:00.000Z`, end: `2026-12-01T${e}:00.000Z` });

describe("subtractIntervals", () => {
  it("실행 중 배정 구간을 가용시간에서 뺀다 (가운데·앞·뒤·여러 구간)", () => {
    expect(subtractIntervals([w("09:00", "13:00")], [w("10:00", "11:00")])).toEqual([w("09:00", "10:00"), w("11:00", "13:00")]);
    expect(subtractIntervals([w("09:00", "13:00")], [w("08:00", "09:30")])).toEqual([w("09:30", "13:00")]);
    expect(subtractIntervals([w("09:00", "13:00")], [w("12:30", "14:00")])).toEqual([w("09:00", "12:30")]);
    expect(subtractIntervals([w("09:00", "13:00"), w("14:00", "15:00")], [w("09:30", "10:00"), w("11:00", "14:30")])).toEqual([
      w("09:00", "09:30"),
      w("10:00", "11:00"),
      w("14:30", "15:00"),
    ]);
  });

  it("겹치지 않으면 그대로, 전부 덮이면 사라진다", () => {
    expect(subtractIntervals([w("09:00", "10:00")], [w("11:00", "12:00")])).toEqual([w("09:00", "10:00")]);
    expect(subtractIntervals([w("09:00", "10:00")], [w("08:00", "12:00")])).toEqual([]);
    expect(subtractIntervals([], [w("08:00", "12:00")])).toEqual([]);
  });

  it("오프셋이 있는 ISO 시각도 같은 순간으로 다룬다", () => {
    expect(subtractIntervals([{ start: "2026-12-01T19:00:00+09:00", end: "2026-12-01T22:00:00+09:00" }], [w("11:00", "12:00")])).toEqual([
      w("10:00", "11:00"),
      w("12:00", "13:00"),
    ]);
  });
});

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

describe("unitCompletedAt (#96)", () => {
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
  const T1 = "2026-12-01T10:00:00.000Z";
  const T2 = "2026-12-03T15:30:00.000Z";

  it("잔여율 0인 LEARN의 완료 시각을 그 블록의 모든 단원에 붙인다", () => {
    expect(unitCompletedAt([t("a", "LEARN", 0, [U("u1"), U("u2")])], [{ task_id: "a", completed_at: T1 }])).toEqual({ u1: T1, u2: T1 });
  });

  it("다른 시각에 완료한 두 단원을 구분한다", () => {
    const tasks = [t("a", "LEARN", 0, [U("u1")]), t("b", "LEARN", 0, [U("u2")])];
    expect(unitCompletedAt(tasks, [{ task_id: "a", completed_at: T1 }, { task_id: "b", completed_at: T2 }])).toEqual({ u1: T1, u2: T2 });
  });

  it("처음 블록을 70% 수행하고 종료 → 잔여 30%라 완료 시각 없음", () => {
    expect(unitCompletedAt([t("a", "LEARN", 30, [U("u1")])], [{ task_id: "a", completed_at: T1 }])).toEqual({});
  });

  it("인출·복습은 잔여 0이어도 단원 완료 시각을 만들지 않는다", () => {
    const tasks = [t("r", "RECALL", 0, [U("u1")]), t("v", "REVIEW", 0, [U("u2")])];
    expect(unitCompletedAt(tasks, [{ task_id: "r", completed_at: T1 }, { task_id: "v", completed_at: T2 }])).toEqual({});
  });

  it("구현 가정: 잔여 0인 LEARN에 완료 기록이 없으면 시각을 지어내지 않는다 (완료 단원으로는 남음)", () => {
    const tasks = [t("a", "LEARN", 0, [U("u1")])];
    expect(unitCompletedAt(tasks, [])).toEqual({});
    expect(completedUnitIds(tasks)).toEqual(["u1"]);
  });

  it("구현 가정: 한 단원을 덮는 LEARN이 여럿이면 가장 이른 완료 시각 (추가 학습은 보강)", () => {
    const tasks = [t("extra", "LEARN", 0, [U("u1")]), t("a", "LEARN", 0, [U("u1")])];
    // 오프셋이 있는 시각도 같은 순간으로 비교
    const earlier = "2026-12-01T18:00:00+09:00"; // = 09:00Z
    expect(unitCompletedAt(tasks, [{ task_id: "extra", completed_at: T2 }, { task_id: "a", completed_at: earlier }])).toEqual({ u1: earlier });
    expect(unitCompletedAt([...tasks].reverse(), [{ task_id: "a", completed_at: earlier }, { task_id: "extra", completed_at: T2 }])).toEqual({ u1: earlier });
  });

  it("문제 범위는 무시하고, 키는 항상 completedUnitIds의 부분집합", () => {
    const tasks = [
      t("a", "LEARN", 0, [U("u1"), { kind: "QUESTION", id: "q1" }]),
      t("b", "LEARN", 0, [U("u2")]),
      t("c", "LEARN", 50, [U("u3")]),
    ];
    const out = unitCompletedAt(tasks, [{ task_id: "a", completed_at: T1 }, { task_id: "c", completed_at: T2 }]);
    expect(out).toEqual({ u1: T1 });
    for (const k of Object.keys(out)) expect(completedUnitIds(tasks)).toContain(k);
  });
});
