import { describe, expect, it } from "vitest";
import { allHeld, examLabelSide } from "./plan-result";

describe("계획 확인 화면 판정 (#272)", () => {
  it("배정 0개·보류 9개면 모두 보류 — 성공 문구를 띄우지 않는다", () => {
    expect(allHeld(0, 9)).toBe(true);
  });

  it("배정이 하나라도 있거나 보류가 없으면 모두 보류가 아니다", () => {
    expect(allHeld(3, 2)).toBe(false);
    expect(allHeld(0, 0)).toBe(false);
  });

  it("열이 하나뿐(시험일만 보임)이면 시험 이름을 선 오른쪽에 붙여 잘리지 않게 한다", () => {
    expect(examLabelSide(0, 1)).toBe("right");
  });

  it("앞쪽 절반은 오른쪽, 뒤쪽 절반(보통 마지막 날 시험)은 왼쪽", () => {
    expect(examLabelSide(0, 14)).toBe("right");
    expect(examLabelSide(6, 14)).toBe("right");
    expect(examLabelSide(7, 14)).toBe("left");
    expect(examLabelSide(13, 14)).toBe("left");
  });
});
