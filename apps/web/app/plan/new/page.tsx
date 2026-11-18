// S01 계획 만들기 — F01(과목 직접 입력) · F02/F03(외부 AI 프롬프트 안내·아웃풋 수신) · F04(계획 생성)
export default function PlanNewPage() {
  return (
    <section>
      <h1>S01 계획 만들기</h1>
      <ol>
        <li>과목명·시험일·과목 중요도 직접 입력 (Data 2번)</li>
        <li>외부 AI용 프롬프트 복사 → 실라버스/짭라버스 텍스트 붙여넣기 (Data 3번)</li>
        <li>기보유 문제 태스크 리스트 붙여넣기 (Data 4번)</li>
        <li>시간 조건 확보 (Google Calendar — 세부 미정)</li>
        <li>계획 생성</li>
      </ol>
    </section>
  );
}
