// S04 과업 수행 — F06(타이머) · F07(현재 잔여분 기준 수행률 1%p 입력·블록 메모)
import TaskRunner from "./task-runner";

export default async function RunPage({
  params,
  searchParams,
}: {
  params: Promise<{ taskId: string }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { taskId } = await params;
  const { block } = await searchParams;
  const blockId = typeof block === "string" ? block : null;
  // 다음 배정으로 넘어오면 화면 상태(타이머·입력·안내)를 새로 시작
  return <TaskRunner key={`${taskId}:${blockId ?? ""}`} taskId={taskId} blockId={blockId} />;
}
