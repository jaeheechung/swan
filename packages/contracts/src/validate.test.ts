import { describe, expect, it } from "vitest";
import { Chapter, Course, ProblemSet, QuestionItem, StudyUnit, Task } from "./schemas";
import { questionCount, validatePlanData, type PlanData } from "./validate";

function base(): PlanData {
  return {
    courses: [
      Course.parse({ course_id: "c1", name: "금융공학", exam_date: "2026-12-10" }),
      Course.parse({ course_id: "c2", name: "선형대수", exam_date: "2026-12-12" }),
    ],
    chapters: [
      Chapter.parse({ chapter_id: "ch1", course_id: "c1", name: "Ch.3 파생상품" }),
      Chapter.parse({ chapter_id: "ch2", course_id: "c2", name: "Ch.1 행렬" }),
    ],
    units: [
      StudyUnit.parse({ unit_id: "u1", chapter_id: "ch1", name: "바이노미얼 모델", display_order: 1 }),
      StudyUnit.parse({ unit_id: "u9", chapter_id: "ch2", name: "행렬곱", display_order: 1 }),
    ],
    problemSets: [ProblemSet.parse({ problem_set_id: "ps1", course_id: "c1", label: "2025년 기출", question_range_raw: "3-5" })],
    questions: ["3", "4", "5"].map((n) =>
      QuestionItem.parse({ question_id: `q${n}`, problem_set_id: "ps1", label: n, unit_ids: ["u1"] }),
    ),
    tasks: [
      Task.parse({
        task_id: "t1", series_id: "s1", course_id: "c1", activity: "LEARN", round_no: 1, tier: "CORE", required_unit_ids: [],
        items: [{ item_id: "i1", task_id: "t1", scope_ref: { kind: "UNIT", id: "u1" }, order: 0 }],
      }),
      Task.parse({
        task_id: "t2", series_id: "s2", course_id: "c1", activity: "RECALL", round_no: 1, tier: "CORE", required_unit_ids: ["u1"],
        items: [{ item_id: "i2", task_id: "t2", scope_ref: { kind: "QUESTION", id: "q5" }, order: 0 }],
      }),
    ],
  };
}

const codes = (d: PlanData) => validatePlanData(d).map((i) => i.code);

describe("공통 스키마 참조 검증", () => {
  it("정상 데이터는 문제 없음", () => {
    expect(validatePlanData(base())).toEqual([]);
  });

  it("문항 수는 중복 제거 후 계산 (question_count 파생)", () => {
    expect(questionCount("ps1", base().questions)).toBe(3);
  });

  it("다른 과목의 범위가 섞이면 거부 (§8.3.3)", () => {
    const d = base();
    d.questions[0] = { ...d.questions[0]!, unit_ids: ["u9"] };
    expect(codes(d)).toContain("CROSS_COURSE_REF");
  });

  it("같은 자료의 같은 문항을 중복 생성하지 않음 (§8.4)", () => {
    const d = base();
    d.questions.push(QuestionItem.parse({ question_id: "q5b", problem_set_id: "ps1", label: "5", unit_ids: ["u1"] }));
    expect(codes(d)).toContain("DUPLICATE_QUESTION");
  });

  it("(series_id, round_no) 중복 방지 (§8.5)", () => {
    const d = base();
    d.tasks[1] = { ...d.tasks[1]!, series_id: "s1" };
    expect(codes(d)).toContain("DUPLICATE_SERIES_ROUND");
  });

  it("존재하지 않는 범위 참조는 거부 (LLM 출력 검증)", () => {
    const d = base();
    d.tasks[1] = { ...d.tasks[1]!, items: [{ item_id: "i2", task_id: "t2", scope_ref: { kind: "QUESTION", id: "q99" }, order: 0 }] };
    expect(codes(d)).toContain("MISSING_REF");
  });
});
