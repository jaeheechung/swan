import type { Course } from "@swan/contracts";
import type { TimeWindow } from "./availability-intervals";

/** 등록된 시험일의 한국 시각 0시부터 확인된 시험 종료 시각까지. */
export function examDayPeriods(courses: Course[], endByCourse: Readonly<Record<string, string>> = {}) {
  const periods = new Map<string, TimeWindow>();
  for (const course of courses) {
    if (!Object.hasOwn(endByCourse, course.course_id)) continue;
    const timestamp = endByCourse[course.course_id]!;
    const start = Date.parse(`${course.exam_date}T00:00:00+09:00`);
    const end = Date.parse(timestamp);
    if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(timestamp) || !(end > start)) {
      throw new RangeError(`시험 종료 시각은 시간대를 포함하고 시험일 0시 이후여야 합니다: ${course.course_id}`);
    }
    periods.set(course.course_id, { start, end });
  }
  return periods;
}
