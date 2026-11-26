import type { Task } from "@swan/contracts";
import { describe, expect, it } from "vitest";
import { completedUnitIds, remainingEstimate } from "./plan-math";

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
