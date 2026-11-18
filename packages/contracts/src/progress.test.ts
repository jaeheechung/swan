// 명세 §10.2 검증 사례 중 수행률·잔여율 관련 항목
import { describe, expect, it } from "vitest";
import { applyProgress, cumulativeCompletion, InvalidProgressError, recordProgress } from "./progress";
import { StudyUnit, Task } from "./schemas";

const baseTask = Task.parse({
  task_id: "t1",
  series_id: "s1",
  course_id: "c1",
  activity: "RECALL",
  round_no: 1,
  tier: "CORE",
  required_unit_ids: ["u1"],
  items: [{ item_id: "i1", task_id: "t1", scope_ref: { kind: "QUESTION", id: "q5" }, order: 0 }],
});

describe("블록 잔여율 갱신 (U4)", () => {
  it("초기 잔여율은 100", () => {
    expect(baseTask.remaining_percent).toBe(100);
  });

  it("100 → 70% 수행 → 30 → 50% 수행 → 15 → 100% → 0", () => {
    const a = applyProgress(100, 70);
    expect(a).toBe(30);
    const b = applyProgress(a, 50);
    expect(b).toBe(15);
    expect(applyProgress(b, 100)).toBe(0);
  });

  it("0% 응답은 잔여 유지 (완료 아님)", () => {
    expect(applyProgress(30, 0)).toBe(30);
  });

  it("1%p 정수만 허용", () => {
    expect(applyProgress(100, 71)).toBe(29);
    expect(() => applyProgress(100, 70.5)).toThrow(InvalidProgressError);
    expect(() => applyProgress(100, 101)).toThrow(InvalidProgressError);
  });

  it("반올림만으로 양수 잔여가 0이 되지 않음", () => {
    let r = 100;
    for (let i = 0; i < 20; i++) r = applyProgress(r, 99);
    expect(r).toBeGreaterThan(0);
  });

  it("메모는 같은 블록에 유지되고, 빈 메모가 기존 메모를 지우지 않음", () => {
    const t1 = recordProgress(baseTask, { task_id: "t1", progress_percent: 70, note: "5번 마지막 계산 다시" });
    expect(t1.remaining_percent).toBe(30);
    expect(t1.resume_note).toBe("5번 마지막 계산 다시");
    expect(cumulativeCompletion(t1)).toBe(70);
    const t2 = recordProgress(t1, { task_id: "t1", progress_percent: 50 });
    expect(t2.remaining_percent).toBe(15);
    expect(t2.resume_note).toBe("5번 마지막 계산 다시");
    expect(t2.task_id).toBe("t1");
  });
});

describe("U5 제외 필드", () => {
  it("StudyUnit에 단원 중요도·기존 학습 여부가 들어오면 거부", () => {
    const r = StudyUnit.safeParse({
      unit_id: "u1",
      chapter_id: "ch1",
      name: "바이노미얼 모델",
      display_order: 1,
      prior_studied: true,
    });
    expect(r.success).toBe(false);
  });
});
