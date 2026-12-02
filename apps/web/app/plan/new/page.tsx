// S01 계획 만들기 — F01(과목 직접 입력) · F02/F03(실라버스 파일 업로드 · 외부 AI 프롬프트 안내·아웃풋 수신) · 가용시간 · F04(계획 생성)
import { EXTERNAL_PROMPTS, SYLLABUS_INPUT_LIMITS, SyllabusFileMime } from "@swan/agent";
import { demoResetAllowed } from "@/lib/server/auth";
import PlanBuilder from "./plan-builder";

// 환경변수를 요청 시점에 읽음 (빌드 시점 값으로 고정되지 않게)
export const dynamic = "force-dynamic";

export default function PlanNewPage() {
  // 외부 AI용 프롬프트는 정적 문안 — 서비스 LLM을 부르지 않음 (§4.8)
  // 실라버스 업로드 제한은 서버 쪽 값(SYLLABUS_INPUT_LIMITS)을 그대로 넘겨 화면에서 먼저 확인 (에이전트 코드를 브라우저로 보내지 않게)
  return (
    <PlanBuilder
      prompts={EXTERNAL_PROMPTS}
      syllabusLimits={{ ...SYLLABUS_INPUT_LIMITS, mimes: SyllabusFileMime.options }}
      canReset={demoResetAllowed()}
      ai={process.env.LLM_PROVIDER === "gemini" ? "gemini" : "mock"}
    />
  );
}
