/** 리플래닝(#213) 결과 한 줄: 앞으로의 블록 수(이전과의 차이)와 보류 수 */
import type { ScheduleView } from "@/lib/server/views";

type Counts = Pick<ScheduleView, "holds"> & { blocks: Pick<ScheduleView["blocks"][number], "is_past">[] };
const futureCount = (v: Counts) => v.blocks.filter((b) => !b.is_past).length;

export function replanSummary(before: Counts | null, after: Counts): string {
  const n = futureCount(after);
  const diff = before ? n - futureCount(before) : 0;
  const delta = before && diff !== 0 ? ` (${diff > 0 ? "+" : ""}${diff})` : "";
  return `남은 블록 ${n}개${delta} · 보류 ${after.holds.length}개로 다시 놓았어요`;
}
