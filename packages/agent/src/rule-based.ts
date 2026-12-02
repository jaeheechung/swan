/**
 * 앱이 쓰는 규칙 기반 에이전트 (#110). 실제 LLM 연결 전 프로토타입 테스트용이다.
 *
 * - buildInitialTasks(F04): 최초 과업 정책(학습 → 기출문제풀이 → 복습, initial-task-policy.ts)으로 만든다.
 * - parseSyllabus·readSyllabus·parseProblemList(F02·F03): mock 그대로다(LLM_PROVIDER=gemini면 gemini.ts가 대신한다).
 *
 * TODO(LLM 파트): 최초 생성 전 자연어 요청은 interpretRequest(#105)로 연결한다.
 * - #228: 학생이 직접 입력한 기출(DB exam_set, #91 저장 위치)은 options.exam_set_ids·question_minutes로 받아
 *   기출문제풀이 과업으로 만든다. 지정하지 않은 문제 자료(외부 AI 문제 목록)는 지금처럼 단원 연습문제(1차 복습 지침)다.
 * - 학습 강도(#155)는 options.intensity를 그대로 정책에 넘긴다 (핵심 위주 1 · 기본 2 · 반복 강화 3회 복습, 설계 정리 D3).
 * TODO(LLM 파트): 미리보기의 diagnostics(기출 없음·연습문제 처리 등)는 BuildTasksResult에 자리가 없어 아직 버린다.
 */
import { createInitialTaskPreviewer } from "./initial-task-policy";
import { createMockAgent, type MockAgentOptions } from "./mock";
import type { SwanAgent } from "./types";

export function createRuleBasedAgent(opts: MockAgentOptions = {}): SwanAgent {
  const mock = createMockAgent(opts);
  const previewer = createInitialTaskPreviewer({ newId: opts.newId });
  return {
    ...mock,
    async buildInitialTasks(ctx, options) {
      // 구현 가정: 앱에는 아직 최초 생성 전 요청 입력(#105)이 없어 학습 분할 없이 만든다. 강도를 안 보내면 STANDARD.
      // #184: 실라버스 해석이 돌려준 단원별 주 수가 있으면 단원별 예상시간을 그 비율로 계산한다.
      const workloads = (options?.unit_workloads ?? []).filter((w) => ctx.units.some((u) => u.unit_id === w.unit_id));
      // #228: 이번 대상 과목의 자료·문항만 넘김 (정책은 없는 참조를 거부)
      const examSetIds = (options?.exam_set_ids ?? []).filter((id) => ctx.problemSets.some((p) => p.problem_set_id === id));
      const questionMinutes = (options?.question_minutes ?? []).filter((q) => ctx.questions.some((x) => x.question_id === q.question_id));
      const preferences = {
        ...(workloads.length ? { unit_workloads: workloads } : {}),
        ...(examSetIds.length ? { exam_set_ids: examSetIds } : {}),
        ...(questionMinutes.length ? { question_minutes: questionMinutes } : {}),
      };
      const { plan } = await previewer.preview(ctx, {
        intensity: options?.intensity,
        ...(Object.keys(preferences).length ? { preferences } : {}),
      });
      return plan;
    },
  };
}
