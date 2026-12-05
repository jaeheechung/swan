import { describe, expect, it } from "vitest";
import { reviewChoices, toggleAnswer } from "./review-answers";

const at = (time: string) => `2026-12-01T${time}:00+09:00`;
// 한 과업(A)이 짧은 빈 시간에 맞춰 두 배정으로 나뉨 + 다른 과업(B)
const a0 = { block_id: "a0", task_id: "A", start: at("19:00"), split_index: 0 };
const a1 = { block_id: "a1", task_id: "A", start: at("20:00"), split_index: 1 };
const b0 = { block_id: "b0", task_id: "B", start: at("21:00"), split_index: 0 };
const targets = [a1, b0, a0]; // 화면 순서와 무관하게 시작 시각 순으로 판단

describe("하루 정리: 나뉜 배정에 고를 수 있는 답 (#273)", () => {
  it("아무 답도 없으면 모두 고를 수 있다", () => {
    const c = reviewChoices(targets, {});
    for (const id of ["a0", "a1", "b0"]) expect(c[id]).toEqual({ locked: false, noFull: false });
  });

  it("앞 배정에 '다 했어요 100%'를 고르면 같은 과업의 뒤 배정은 답할 수 없다 (두 번째 100% 불가)", () => {
    const c = reviewChoices(targets, { a0: 100 });
    expect(c.a1).toEqual({ locked: true, noFull: false });
    expect(c.a0).toEqual({ locked: false, noFull: false });
    // 다른 과업은 영향 없음
    expect(c.b0).toEqual({ locked: false, noFull: false });
  });

  it("뒤 배정에 답이 있으면 앞 배정은 100%만 고를 수 없다 (100%가 먼저 적용돼 뒤 배정이 거부되므로)", () => {
    expect(reviewChoices(targets, { a1: 100 }).a0).toEqual({ locked: false, noFull: true });
    expect(reviewChoices(targets, { a1: 0 }).a0).toEqual({ locked: false, noFull: true });
  });

  it("앞 배정 50%·뒤 배정 100%는 둘 다 고를 수 있다 (잔여 100 → 50 → 0)", () => {
    const c = reviewChoices(targets, { a0: 50, a1: 100 });
    expect(c.a1!.locked).toBe(false);
    expect(c.a0).toEqual({ locked: false, noFull: true });
  });

  it("100% 미만 답(0% 포함)은 뒤 배정을 막지 않는다 — 0%는 완료가 아님", () => {
    expect(reviewChoices(targets, { a0: 0 }).a1).toEqual({ locked: false, noFull: false });
    expect(reviewChoices(targets, { a0: 75 }).a1).toEqual({ locked: false, noFull: false });
  });

  it("앞 배정 100%를 해제(null)하면 뒤 배정이 다시 열린다", () => {
    expect(reviewChoices(targets, { a0: null }).a1).toEqual({ locked: false, noFull: false });
  });

  it("고른 답을 다시 누르면 해제되고, 다른 답을 누르면 바뀐다", () => {
    expect(toggleAnswer(100, 100)).toBeNull();
    expect(toggleAnswer(0, 0)).toBeNull();
    expect(toggleAnswer(50, 100)).toBe(100);
    expect(toggleAnswer(null, 0)).toBe(0);
    expect(toggleAnswer(undefined, 25)).toBe(25);
  });
});
