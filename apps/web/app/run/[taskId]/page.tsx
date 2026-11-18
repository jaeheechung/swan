// S04 과업 수행 — F06(원형 타이머) · F07(현재 잔여분 기준 수행률 1%p 입력·블록 메모)
export default async function RunPage({ params }: { params: Promise<{ taskId: string }> }) {
  const { taskId } = await params;
  return (
    <section>
      <h1>S04 과업 수행</h1>
      <p>task_id: {taskId}</p>
      <p>타이머 종료 ≠ 100% 완료. 수행률은 현재 잔여분 기준으로 입력합니다.</p>
    </section>
  );
}
