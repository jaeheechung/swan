import { Task } from "@swan/contracts";
import { ExecutionSession, ProgressRecord } from "@swan/db";
import { expect, it, vi } from "vitest";
import { taskCompletionEnds } from "./task-completions";

it("잔여 0 응답에 연결된 종료 세션만 실제 완료 시각을 제공한다", async () => {
  const ids = ["done", "partial", "unlinked"];
  const tasks = ids.map((id) => Task.parse({ task_id: id, series_id: id, course_id: "c", activity: "LEARN",
    round_no: 1, tier: "CORE", required_unit_ids: [], remaining_percent: id === "partial" ? 30 : 0,
    items: [{ task_id: id, item_id: id, scope_ref: { kind: "UNIT", id }, order: 0 }] }));
  const records = ids.map((id) => ProgressRecord.parse({ record_id: id, request_id: id, task_id: id,
    session_id: id === "unlinked" ? null : "s", block_id: null, progress_percent: id === "partial" ? 70 : 100,
    remaining_before: 100, remaining_after: id === "partial" ? 30 : 0, note: null, created_at: "2026-12-02T00:01:00Z" }));
  const ended = "2026-12-01T14:58:00Z";
  const session = ExecutionSession.parse({ session_id: "s", task_id: "done", block_id: null, status: "ENDED",
    started_at: "2026-12-01T14:00:00Z", ended_at: ended, active_seconds: 3480, events: [] });
  const repo = { listProgressRecords: vi.fn(async () => records), getSession: vi.fn(async () => session) };
  await expect(taskCompletionEnds(repo, "owner", tasks)).resolves.toEqual({ done: ended });
  expect(repo.getSession).toHaveBeenCalledExactlyOnceWith("owner", "s");
});
