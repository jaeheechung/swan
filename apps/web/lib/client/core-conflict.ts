// F11 핵심 충돌 패널(app/schedule/core-conflict.tsx)의 계산·선택 요청 (순수 함수 + 주입한 api로 테스트)
import type { Activity } from "@swan/contracts";
import type { CoreConflictView, ScheduleView, TaskSummary } from "@/lib/server/views";
import { ApiError, api, errorText } from "./api";
import { minutesBetween } from "./format";

export type ConflictOption = CoreConflictView["options"][number];
export type ConflictNotice = { kind: "error" | "warn"; text: string };

const ACTIVITIES: Activity[] = ["LEARN", "RECALL", "REVIEW"];

export const NOT_APPLIED_NOTICE: ConflictNotice = {
  kind: "warn",
  text: "그사이 일정이 바뀌어서 이번에는 고른 안이 적용되지 않았어요. 같은 상황이 다시 생기면 고른 대로 놓을게요.",
};
export const STALE_NOTICE: ConflictNotice = { kind: "warn", text: "그사이 일정이 바뀌었어요. 지금 상황으로 다시 불러왔어요." };

/** 지금 놓인 안: 고른 게 있으면 그 과업을 남기는 안, 없거나 두 안에 없는 과업이면 기본안(options[0]) */
export function appliedOptionIndex(conflict: Pick<CoreConflictView, "options" | "chosen_task_id">): number {
  const keep = conflict.chosen_task_id ?? conflict.options[0]?.keep_task_id;
  return Math.max(0, conflict.options.findIndex((o) => o.keep_task_id === keep));
}

/**
 * 비교 상자에 세는 돌의 마감 시각. 스케줄러의 시험 마감과 같은 기준(시험일 한국 시각 0시,
 * packages/scheduler/src/index.ts의 deadlines)이라 스케줄러가 시험 전에 놓은 블록과 화면이 세는 블록이 같음
 */
export function examCutoffMs(examDate: string | null): number {
  return examDate ? Date.parse(`${examDate}T00:00:00+09:00`) : Infinity;
}

/**
 * 한 안에서 시험 전에 놓이는 돌. 그림(활동별 묶음)과 "돌 N개"·분 합계가 같은 블록에서 나오도록,
 * 과업 정보를 모르는 블록은 셈과 그림에서 함께 뺌
 */
export function optionStones(option: ConflictOption, tasks: Record<string, TaskSummary>, examDate: string | null) {
  const cutoff = examCutoffMs(examDate);
  // ISO 문자열 비교는 같은 형식(UTC Z)일 때만 맞으므로 시각으로 비교
  const before = option.blocks.filter((b) => Date.parse(b.start) < cutoff && tasks[b.task_id] !== undefined);
  const minutes = before.reduce((s, b) => s + minutesBetween(b.start, b.end), 0);
  const groups = ACTIVITIES.map((a) => ({ a, blocks: before.filter((b) => tasks[b.task_id]!.activity === a) })).filter((g) => g.blocks.length > 0);
  return { before, minutes, groups };
}

type Call = typeof api;

/**
 * 고른 안을 보내고 화면에 둘 일정·안내를 돌려줌.
 * - applied:false → 바뀐 일정 + "적용되지 않았어요"
 * - 409 CONFLICT_STALE → 지금 일정을 다시 읽어 + "다시 불러왔어요"
 * - 그 밖의 실패 → 일정은 그대로(null) + 오류 안내
 * 안내는 패널이 아닌 ScheduleList가 들고 있어서, 재계획으로 충돌이 바뀌거나 사라져 패널이 다시 그려져도 남음
 */
export async function submitConflictChoice(
  conflict: Pick<CoreConflictView, "conflict_id">,
  keepTaskId: string,
  call: Call = api,
): Promise<{ schedule: ScheduleView | null; notice: ConflictNotice | null }> {
  try {
    const r = await call<{ applied: boolean; schedule: ScheduleView }>("/api/core-conflict/choice", {
      method: "POST",
      body: { conflict_id: conflict.conflict_id, keep_task_id: keepTaskId },
    });
    return { schedule: r.schedule, notice: r.applied ? null : NOT_APPLIED_NOTICE };
  } catch (e) {
    if (!(e instanceof ApiError && e.code === "CONFLICT_STALE")) return { schedule: null, notice: { kind: "error", text: errorText(e) } };
    // 화면이 들고 있던 충돌이 지났음 → 지금 일정을 다시 읽어 새 비교를 보여 줌
    try {
      const { schedule } = await call<{ schedule: ScheduleView }>("/api/schedule");
      return { schedule, notice: STALE_NOTICE };
    } catch (e2) {
      return { schedule: null, notice: { kind: "error", text: errorText(e2) } };
    }
  }
}
