/**
 * 고정 일정 조회 (#211): 수업(#209) + 캘린더 일정(#210)을 한 형식으로. 서버 전용 (저장소 계층만 씀)
 */
import type { LockedRepository, Repository } from "@swan/db";
import { buildFixedEvents, type FixedEvent } from "@/lib/shared/fixed-schedule";

export async function getFixedSchedule(repo: Repository | LockedRepository, ownerId: string, from: string, to: string): Promise<FixedEvent[]> {
  const [classes, calendar, exclusions, courses] = await Promise.all([repo.listClassSlots(ownerId), repo.listCalendarBusy(ownerId), repo.listFixedExclusions(ownerId), repo.listCourses(ownerId)]);
  // 날짜별로 지운 수업(#212)은 빼고 펼침 (지운 캘린더 일정은 바쁜 구간에서 이미 지워짐)
  const excludedClasses = new Set(exclusions.filter((x) => x.kind === "CLASS").map((x) => x.ref_key));
  // 시험이 끝난 과목의 수업은 시험일(당일 포함)부터 빼고 펼침 (#231)
  return buildFixedEvents({ classes, calendar, from, to, excludedClasses, courses });
}
