import { describe, expect, it } from "vitest";
import { nextBlockAfter } from "./next-block";

const at = (date: string, time: string) => `${date}T${time}:00+09:00`;
const d = "2026-12-01";
const block = (id: string, task: string, start: string, end: string, date = d) => ({ block_id: id, task_id: task, start: at(date, start), end: at(date, end) });

describe("학습을 끝내면 다음 배정으로", () => {
  const blocks = [
    block("b1", "A", "19:00", "19:50"),
    block("b4", "C", "21:00", "21:40"),
    block("b2", "A", "20:00", "20:20"), // 방금 한 과업의 남은 분량이 다시 놓임
    block("b3", "B", "20:30", "21:00"),
  ];

  it("방금 한 과업은 건너뛰고, 지금 학습일에서 가장 먼저 시작하는 다른 배정", () => {
    expect(nextBlockAfter(blocks, "A", at(d, "19:45"))?.block_id).toBe("b3");
  });

  it("늦게 끝내 다음 배정이 이미 시작됐으면 그 배정 (끝난 배정은 제외)", () => {
    expect(nextBlockAfter(blocks, "A", at(d, "20:40"))?.block_id).toBe("b3");
    expect(nextBlockAfter(blocks, "A", at(d, "21:05"))?.block_id).toBe("b4");
  });

  it("오늘 남은 배정이 없으면 null (하루 마무리로)", () => {
    expect(nextBlockAfter(blocks, "A", at(d, "21:50"))).toBeNull();
  });

  it("다음 학습일(오전 6시 이후)의 배정으로는 넘어가지 않고, 자정~05:59 배정은 같은 학습일로 본다", () => {
    const late = [block("n1", "B", "00:30", "01:00", "2026-12-02"), block("m1", "C", "06:00", "06:30", "2026-12-02")];
    expect(nextBlockAfter(late, "A", at(d, "23:30"))?.block_id).toBe("n1");
    expect(nextBlockAfter([late[1]!], "A", at(d, "23:30"))).toBeNull();
  });
});
