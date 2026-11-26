import type { PlanContext } from "./types";

/** 실제 강의 자료가 아닌 정책 검증용 고정 샘플. 3단원에는 문제가 없다. */
export function policyFixture(): PlanContext {
  return {
    courses: [{ course_id: "ai", name: "인공지능", exam_date: "2026-12-10", priority_level: "NORMAL" }],
    chapters: [{ chapter_id: "ch1", course_id: "ai", name: "탐색" }, { chapter_id: "ch2", course_id: "ai", name: "추론" }],
    units: [
      { unit_id: "u1", chapter_id: "ch1", name: "비정보 탐색", display_order: 1 },
      { unit_id: "u2", chapter_id: "ch1", name: "휴리스틱 탐색", display_order: 2 },
      { unit_id: "u3", chapter_id: "ch2", name: "명제 논리", display_order: 3 },
    ],
    problemSets: [{ problem_set_id: "midterm", course_id: "ai", label: "가상 2025 중간고사 기출", question_range_raw: "1-5" }],
    questions: [
      { question_id: "q1", problem_set_id: "midterm", label: "1", unit_ids: ["u1"] },
      { question_id: "q2", problem_set_id: "midterm", label: "2", unit_ids: ["u1"] },
      { question_id: "q3", problem_set_id: "midterm", label: "3", unit_ids: ["u1"] },
      { question_id: "q4", problem_set_id: "midterm", label: "4", unit_ids: ["u2"] },
      { question_id: "q5", problem_set_id: "midterm", label: "5", unit_ids: ["u1", "u2"] },
    ],
  };
}
