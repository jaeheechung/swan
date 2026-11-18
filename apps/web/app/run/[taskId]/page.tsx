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
  return <TaskRunner taskId={taskId} blockId={typeof block === "string" ? block : null} />;
}
