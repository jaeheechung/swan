import type { Task } from "@swan/contracts";
import type { Repository } from "@swan/db";

/** Only the session linked to the response that finished this task identifies its actual end. */
export async function taskCompletionEnds(repo: Pick<Repository, "listProgressRecords" | "getSession">, ownerId: string, tasks: Task[]): Promise<Record<string, string>> {
  const done = new Set(tasks.filter((task) => task.remaining_percent === 0).map((task) => task.task_id));
  if (!done.size) return {};
  const records = await repo.listProgressRecords(ownerId);
  const ends: Record<string, string> = {};
  await Promise.all(records.map(async (record) => {
    if (!done.has(record.task_id) || record.remaining_after !== 0 || !record.session_id) return;
    const session = await repo.getSession(ownerId, record.session_id);
    if (session.task_id === record.task_id && session.status === "ENDED" && session.ended_at) {
      ends[record.task_id] = session.ended_at;
    }
  }));
  return ends;
}
