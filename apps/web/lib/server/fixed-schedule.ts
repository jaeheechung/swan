/**
 * 고정 일정 조회 (#211): 수업(#209) + 캘린더 일정(#210)을 한 형식으로. 서버 전용 (저장소 계층만 씀)
 */
import type { LockedRepository, Repository } from "@swan/db";
import { buildFixedEvents, type FixedEvent } from "@/lib/shared/fixed-schedule";

export async function getFixedSchedule(repo: Repository | LockedRepository, ownerId: string, from: string, to: string): Promise<FixedEvent[]> {
  const [classes, calendar] = await Promise.all([repo.listClassSlots(ownerId), repo.listCalendarBusy(ownerId)]);
  return buildFixedEvents({ classes, calendar, from, to });
}
