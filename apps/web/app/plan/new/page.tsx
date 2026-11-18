// S01 계획 만들기 — F01(과목 직접 입력) · F02/F03(외부 AI 프롬프트 안내·아웃풋 수신) · 가용시간 · F04(계획 생성)
import { EXTERNAL_PROMPTS } from "@swan/agent";
import PlanBuilder from "./plan-builder";

export default function PlanNewPage() {
  // 외부 AI용 프롬프트는 정적 문안 — 서비스 LLM을 부르지 않음 (§4.8)
  return <PlanBuilder prompts={EXTERNAL_PROMPTS} />;
}
