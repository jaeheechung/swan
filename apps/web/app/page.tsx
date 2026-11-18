import Link from "next/link";

export default function Home() {
  return (
    <section>
      <h1>SWAN</h1>
      <p>계획 생성 → 실제 수행 → 수행량·시간 기록 → 잔여 계획 조정</p>
      <ol>
        <li><Link href="/plan/new">S01 계획 만들기</Link>: 과목 입력, 외부 AI 결과 붙여넣기, 가용시간, 계획 생성</li>
        <li><Link href="/schedule">S02 스케줄</Link>: 날짜별 시각 목록, 블록을 눌러 수행</li>
        <li>S04 과업 수행: 타이머, 수행률·메모 입력 → 자동 재계획</li>
        <li><Link href="/tasks">S03 전체 과업</Link>: 과목 → 활동 → 블록의 잔여율·메모·보류</li>
      </ol>
      <p className="muted">지금은 서비스 LLM 대신 가짜 응답(고정 예시)을 씁니다. 화면은 명세 §5 IA를 따릅니다.</p>
    </section>
  );
}
