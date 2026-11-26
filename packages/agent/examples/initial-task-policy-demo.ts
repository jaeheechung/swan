/** 외부 API 없이 정책 결과를 확인하는 가상 자료 예시. */
import { createInitialTaskPreviewer, type InitialTaskPreview } from "../src/initial-task-policy";
import { policyFixture } from "../src/initial-task-policy.fixture";

async function main() {
  let counter = 0;
  const planner = createInitialTaskPreviewer({ newId: (prefix) => `${prefix}_${++counter}` });
  const ctx = policyFixture();
  const print = (title: string, result: InitialTaskPreview) => {
    console.log(`\n${title}\n`);
    console.log("과목: 인공지능 (가상 예시) / 중단원: 비정보 탐색, 휴리스틱 탐색, 명제 논리");
    console.log("표시 순서는 생성 목록이며 날짜·시간 배치는 아직 수행하지 않았습니다.\n");
    for (const task of result.plan.tasks) {
      const meta = result.plan.meta.find((m) => m.task_id === task.task_id)!;
      const group = result.groups.find((g) => g.task_id === task.task_id)!;
      const label = { LEARN: "학습", EXAM: "기출문제풀이", REVIEW: "복습" }[group.kind];
      const prerequisites = task.required_unit_ids.map((id) => ctx.units.find((u) => u.unit_id === id)!.name);
      console.log(`[${label} / ${meta.estimated_minutes}분] ${meta.instruction_text}`);
      if (prerequisites.length) console.log(`  먼저 학습할 단원: ${prerequisites.join(", ")}`);
      console.log(`  구성 이유: ${meta.rationale}`);
    }
    console.log("\n확인할 사항:");
    if (!result.diagnostics.length) console.log("- 없음");
    result.diagnostics.forEach((d) => console.log(`- ${d.message}${d.question_ids ? ` (${d.question_ids.join(", ")})` : ""}`));
  };
  print("예시 1. 기본 구성: 중간고사 기출을 기출로 지정 → 전체 학습 → 기출문제풀이 → 복습 1·2차", await planner.preview(ctx, {
    preferences: { exam_set_ids: ["midterm"] },
  }));
  print("예시 2. 학습 강도 '반복 강화' + 첫 단원 학습 분할: 중단원별 복습 2회", await planner.preview(ctx, {
    intensity: "REINFORCED",
    preferences: { exam_set_ids: ["midterm"], units: [{ unit_id: "u1", learning_parts: [
      { instruction_text: "비정보 탐색 — 탐색 방식과 용어 학습", estimated_minutes: 30 },
      { instruction_text: "비정보 탐색 — 예제를 따라가며 탐색 순서 비교", estimated_minutes: 30 },
    ] }] },
  }));
  print("예시 3. 기출로 지정한 자료가 없을 때: 전체 학습 → 복습 (문제 자료는 연습문제로 복습 지침에 활용)", await planner.preview(ctx));
  console.log("\n이 결과는 정책 미리보기입니다. 실제 앱 저장·배치 및 자연어 해석은 연결하지 않았습니다.");
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
