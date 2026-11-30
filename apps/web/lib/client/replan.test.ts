import { describe, expect, it } from "vitest";
import { replanSummary } from "./replan";

const v = (future: number, past: number, holds: number) => ({
  blocks: [...Array(future).fill({ is_past: false }), ...Array(past).fill({ is_past: true })],
  holds: Array(holds).fill({}) as never[],
});

describe("replanSummary (#213)", () => {
  it("앞으로의 블록만 세고 이전과의 차이를 붙인다", () => {
    expect(replanSummary(v(10, 3, 2), v(12, 3, 0))).toBe("남은 블록 12개 (+2) · 보류 0개로 다시 놓았어요");
    expect(replanSummary(v(10, 0, 0), v(9, 0, 1))).toBe("남은 블록 9개 (-1) · 보류 1개로 다시 놓았어요");
  });
  it("같거나 이전이 없으면 차이를 쓰지 않는다", () => {
    expect(replanSummary(v(5, 0, 0), v(5, 1, 0))).toBe("남은 블록 5개 · 보류 0개로 다시 놓았어요");
    expect(replanSummary(null, v(5, 0, 0))).toBe("남은 블록 5개 · 보류 0개로 다시 놓았어요");
  });
});
