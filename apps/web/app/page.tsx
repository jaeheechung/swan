import Link from "next/link";

const FLOW = [
  { n: "01", href: "/plan/new", title: "계획 만들기", desc: "과목·시험일 입력, 외부 AI 결과 붙여넣기, 가용시간 설정 후 계획 생성" },
  { n: "02", href: "/schedule", title: "스케줄", desc: "날짜·시각별로 배치된 블록을 확인하고 눌러서 바로 수행" },
  { n: "04", href: "/schedule", title: "과업 수행", desc: "타이머로 공부하고 끝나면 수행률·메모 기록 → 자동 재계획" },
  { n: "03", href: "/tasks", title: "전체 과업", desc: "과목 → 활동별 잔여율, 메모, 보류 후보를 한눈에" },
];

export default function Home() {
  return (
    <div className="page">
      <section className="hero">
        <div className="eyebrow">시험기간 학습 내비게이터</div>
        <h1>계획하고, 수행하고, 기록하면 남은 계획이 다시 맞춰집니다</h1>
        <p className="muted">계획 생성 → 실제 수행 → 수행량·시간 기록 → 잔여 계획 조정</p>
        <div className="row" style={{ marginTop: 16 }}>
          <Link href="/plan/new" className="btn primary lg">계획 만들기 시작</Link>
          <Link href="/schedule" className="btn lg">스케줄 보기</Link>
        </div>
      </section>

      <div className="flow">
        {FLOW.map((f) => (
          <Link key={f.n} href={f.href} className="card">
            <div className="num">S{f.n}</div>
            <h3>{f.title}</h3>
            <p className="muted small">{f.desc}</p>
          </Link>
        ))}
      </div>

      {/* 실제 LLM(LLM_PROVIDER=gemini)을 켜면 안내를 숨김 (#169) */}
      {process.env.LLM_PROVIDER !== "gemini" && (
        <p className="notice info" style={{ marginTop: 20 }}>
          지금은 서비스 LLM 대신 가짜 응답(고정 예시)을 씁니다. 붙여넣은 텍스트와 관계없이 같은 예시 단원이 나옵니다.
        </p>
      )}
    </div>
  );
}
