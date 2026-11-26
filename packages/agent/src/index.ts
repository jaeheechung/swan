/**
 * 서비스 LLM 에이전트 — 명세 §7, §8.6
 *
 * LLM이 하는 일 (딱 세 가지):
 *   1) 외부 AI 아웃풋 텍스트(실라버스·짭라버스·문제 태스크 리스트) → 3·4번 공통 스키마로 해석   [F02·F03]
 *   2) 최초 태스크 블록(7번) 구성: 범위 묶기·활동·반복 횟수·차수·수행 지침                     [F04]
 *   3) 사용자의 추가 학습 요청 → 새 태스크 블록 구성                                         [F09]
 *
 * LLM이 하지 않는 일: 수행률 해석(F07), 기존 블록 재배정(F09), 보류 후보 계산(F10), 시간 배치.
 *   → 전부 코드(@swan/contracts, @swan/scheduler).
 *
 * 모든 출력은 withValidation이 zod + validatePlanData로 검증한 뒤에만 저장·스케줄러로 전달됩니다.
 */
import { createGeminiAgent, createGeminiClient } from "./gemini";
import { createRuleBasedAgent } from "./rule-based";
import type { SwanAgent } from "./types";
import { withValidation } from "./validated";

export * from "./types";
export { createMockAgent, type MockAgentOptions } from "./mock";
export { createRuleBasedAgent } from "./rule-based";
export { createGeminiAgent, createGeminiClient, GEMINI_DEFAULT_MODEL, GEMINI_LIMITS, type GeminiClient } from "./gemini";
export { AgentInputError, AgentOutputError, type AgentIssue, withValidation } from "./validated";

/**
 * 앱이 쓰는 에이전트. 항상 검증 래퍼를 거칩니다. 환경변수 `LLM_PROVIDER`로 고릅니다 (#164).
 * - `gemini`: 외부 AI 텍스트 해석(F02·F03)을 Gemini로. `GEMINI_API_KEY` 필수, `GEMINI_MODEL`로 모델 변경 가능
 * - 그 외(`mock` 등, 기본): 해석·추가 요청은 mock
 * 두 경우 모두 최초 과업(F04)은 규칙 기반 정책(#110), 추가 요청(F09)은 아직 mock입니다.
 */
export function createSwanAgent(env: Record<string, string | undefined> = process.env): SwanAgent {
  if (env.LLM_PROVIDER === "gemini") {
    if (!env.GEMINI_API_KEY) throw new Error("LLM_PROVIDER=gemini인데 GEMINI_API_KEY가 없습니다. 저장소 루트 .env에 키를 넣으세요");
    return withValidation(createGeminiAgent({ client: createGeminiClient({ apiKey: env.GEMINI_API_KEY, model: env.GEMINI_MODEL }) }));
  }
  return withValidation(createRuleBasedAgent());
}

export { EXTERNAL_PROMPTS } from "./external-prompts";

export * from "./initial-task-policy";
