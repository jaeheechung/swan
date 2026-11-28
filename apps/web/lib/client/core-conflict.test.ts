import { describe, expect, it, vi } from "vitest";
import type { ScheduleView, TaskSummary } from "@/lib/server/views";
import { ApiError } from "./api";
import { type ConflictOption, NOT_APPLIED_NOTICE, STALE_NOTICE, appliedOptionIndex, examCutoffMs, optionStones, submitConflictChoice } from "./core-conflict";

const task = (task_id: string, activity: TaskSummary["activity"] = "LEARN"): TaskSummary => ({
  task_id,
  course_id: "c1",
  course_name: "금융공학",
  activity,
  round_no: 1,
  tier: "CORE",
  remaining_percent: 100,
  completion_percent: 0,
  instruction_text: null,
  estimated_minutes: 60,
  resume_note: null,
  scope_labels: [],
});
const block = (task_id: string, start: string, end: string) => ({ task_id, start, end, split_index: 0 });
const option = (keep: string, hold: string, blocks: ConflictOption["blocks"]): ConflictOption => ({
  blocks,
  holds: [{ task_id: hold, reason: "NO_CAPACITY" }],
  keep_task_id: keep,
  hold_task_id: hold,
  task: task(keep),
  held_task: task(hold),
});
const conflict = (chosen: string | null) => ({ chosen_task_id: chosen, options: [option("a", "b", []), option("b", "a", [])] });

describe("핵심 충돌 패널 — 지금 놓인 안", () => {
  it("고르기 전에는 기본안(0), 고른 과업을 남기는 안이면 그 안", () => {
    expect(appliedOptionIndex(conflict(null))).toBe(0);
    expect(appliedOptionIndex(conflict("b"))).toBe(1);
  });

  it("고른 과업이 두 안 어디에도 없으면(findIndex -1) 기본안 0으로 떨어진다", () => {
    expect(appliedOptionIndex(conflict("gone"))).toBe(0);
  });
});

describe("핵심 충돌 패널 — 비교 상자의 돌", () => {
  it("시험일 경계는 스케줄러 마감과 같은 한국 시각 0시: 시험 당일 0~9시(KST) 블록은 세지 않는다", () => {
    expect(examCutoffMs("2026-12-12")).toBe(Date.parse("2026-12-11T15:00:00Z"));
    expect(examCutoffMs(null)).toBe(Infinity);
    const o = option("a", "b", [
      block("a", "2026-12-11T23:00:00+09:00", "2026-12-11T23:50:00+09:00"),
      block("a", "2026-12-12T00:00:00+09:00", "2026-12-12T00:30:00+09:00"), // UTC 기준이면 시험 전으로 잘못 셈
    ]);
    const r = optionStones(o, { a: task("a") }, "2026-12-12");
    expect(r.before).toHaveLength(1);
    expect(r.minutes).toBe(50);
  });

  it("과업 정보가 있는 블록만 그림·돌 개수·분 합계에 함께 들어가 서로 맞는다", () => {
    const o = option("a", "b", [
      block("a", "2026-12-01T10:00:00Z", "2026-12-01T11:00:00Z"),
      block("x", "2026-12-01T12:00:00Z", "2026-12-01T12:40:00Z"), // 적용 안 된 안에만 있는 과업
      block("unknown", "2026-12-01T13:00:00Z", "2026-12-01T13:30:00Z"),
    ]);
    const r = optionStones(o, { a: task("a"), x: task("x", "REVIEW") }, null);
    expect(r.before.map((b) => b.task_id)).toEqual(["a", "x"]);
    expect(r.minutes).toBe(100);
    expect(r.groups.map((g) => [g.a, g.blocks.length])).toEqual([["LEARN", 1], ["REVIEW", 1]]);
    expect(r.groups.reduce((s, g) => s + g.blocks.length, 0)).toBe(r.before.length);
  });
});

describe("핵심 충돌 패널 — 안 고르기", () => {
  const schedule = { now: "2026-12-01T00:00:00Z" } as ScheduleView;
  const fresh = { now: "2026-12-01T00:05:00Z" } as ScheduleView;

  it("적용되면 바뀐 일정만 돌려주고 안내는 없다", async () => {
    const call = vi.fn().mockResolvedValue({ applied: true, schedule });
    expect(await submitConflictChoice({ conflict_id: "k" }, "a", call)).toEqual({ schedule, notice: null });
    expect(call).toHaveBeenCalledWith("/api/core-conflict/choice", { method: "POST", body: { conflict_id: "k", keep_task_id: "a" } });
  });

  it("applied:false면 바뀐 일정과 함께 '적용되지 않았어요' 안내", async () => {
    const call = vi.fn().mockResolvedValue({ applied: false, schedule });
    expect(await submitConflictChoice({ conflict_id: "k" }, "a", call)).toEqual({ schedule, notice: NOT_APPLIED_NOTICE });
  });

  it("409 CONFLICT_STALE면 지금 일정을 다시 읽고 '다시 불러왔어요' 안내", async () => {
    const call = vi.fn().mockRejectedValueOnce(new ApiError(409, "CONFLICT_STALE", "지난 충돌")).mockResolvedValueOnce({ schedule: fresh });
    expect(await submitConflictChoice({ conflict_id: "k" }, "a", call)).toEqual({ schedule: fresh, notice: STALE_NOTICE });
    expect(call).toHaveBeenLastCalledWith("/api/schedule");
  });

  it("409 뒤 다시 읽기도 실패하면 일정은 그대로 두고 오류 안내", async () => {
    const call = vi.fn().mockRejectedValueOnce(new ApiError(409, "CONFLICT_STALE", "지난 충돌")).mockRejectedValueOnce(new Error("네트워크"));
    expect(await submitConflictChoice({ conflict_id: "k" }, "a", call)).toEqual({ schedule: null, notice: { kind: "error", text: "네트워크" } });
  });

  it("그 밖의 실패(400 등)는 다시 읽지 않고 오류 안내", async () => {
    const call = vi.fn().mockRejectedValue(new ApiError(400, "NOT_IN_CONFLICT", "두 과업이 아니에요"));
    expect(await submitConflictChoice({ conflict_id: "k" }, "a", call)).toEqual({ schedule: null, notice: { kind: "error", text: "두 과업이 아니에요" } });
    expect(call).toHaveBeenCalledTimes(1);
  });
});
