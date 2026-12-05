import type { AvailabilityWindow } from "./dated-availability";
import type { ScheduleBlock } from "./index";

export const STEP = 10 * 60_000;
export const MAX_BLOCK_MINUTES = 60;
const STUDY_LIMIT = MAX_BLOCK_MINUTES * 60_000;
const COURSE_LIMIT = 120 * 60_000;
// Wall-clock time from the end of the 120th minute. Other courses may use this interval.
const COURSE_REST = 60 * 60_000;

// #271 복습 자리를 찾을 때 같은 ISO 시각 문자열을 수만 번 다시 해석하므로 결과를 기억해 둔다(순수 함수라 결과는 같다).
// 시각은 10분 단위라 서로 다른 값이 많지 않지만, 오래 떠 있는 서버에서 끝없이 커지지 않게 상한을 둔다.
const CACHE_LIMIT = 100_000;
const parsed = new Map<string, number>();
const formatted = new Map<number, string>();
/** Date.parse와 같다. */
export function instant(iso: string): number {
  let value = parsed.get(iso);
  if (value === undefined) {
    if (parsed.size >= CACHE_LIMIT) parsed.clear();
    parsed.set(iso, value = Date.parse(iso));
  }
  return value;
}
/** new Date(at).toISOString()과 같다. */
export function isoOf(at: number): string {
  let value = formatted.get(at);
  if (value === undefined) {
    if (formatted.size >= CACHE_LIMIT) formatted.clear();
    formatted.set(at, value = new Date(at).toISOString());
  }
  return value;
}

export interface PreservedStudyBlock extends AvailabilityWindow {
  course_id: string;
}

/** Old retained blocks cease to affect a replan once there has been a full hour without study. */
export function relevantStudyBlocks(blocks: PreservedStudyBlock[] = [], now: number) {
  const sorted = [...blocks].sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  let i = sorted.length, nextStart = now;
  while (i > 0 && Date.parse(sorted[i - 1]!.end) + COURSE_REST > nextStart) {
    nextStart = Math.min(nextStart, Date.parse(sorted[--i]!.start));
  }
  return sorted.slice(i);
}

interface Run {
  cooldown?: { course: string; until: number; includesNew: boolean };
  earlyReturn?: boolean;
  end: number;
  course: string;
  study: number;
  courseStudy: number;
  // 이미 고정된 과거 기록은 수정할 수 없다. 새 배정이 포함된 구간만 검사한다.
  hasNewStudy: boolean;
  hasNewCourseStudy: boolean;
}
const empty: Run = { end: -Infinity, course: "", study: 0, courseStudy: 0, hasNewStudy: false, hasNewCourseStudy: false };
function append(run: Run, course: string, start: number, end: number, isNew: boolean): Run {
  const studyContinues = start - run.end < STEP;
  const courseContinues = course === run.course && start - run.end < COURSE_REST;
  const courseStudy = (courseContinues ? run.courseStudy : 0) + end - start;
  const hasNewCourseStudy = isNew || (courseContinues && run.hasNewCourseStudy);
  const active = run.cooldown && start < run.cooldown.until ? run.cooldown : undefined;
  // A second course cannot reach 120 consecutive minutes during a 60-minute cooldown.
  const cooldown = courseStudy >= COURSE_LIMIT
    ? { course, until: end + COURSE_REST, includesNew: hasNewCourseStudy }
    : active;
  return { course, end, study: (studyContinues ? run.study : 0) + end - start,
    courseStudy, cooldown, earlyReturn: active?.course === course && (isNew || active.includesNew),
    hasNewStudy: isNew || (studyContinues && run.hasNewStudy),
    hasNewCourseStudy };
}
const valid = (run: Run) => !run.earlyReturn && (!run.hasNewStudy || run.study <= STUDY_LIMIT) &&
  (!run.hasNewCourseStudy || run.courseStudy <= COURSE_LIMIT);

/** Moving a review away can also remove the only course switch between two existing blocks. */
export function respectsStudyLimits(blocks: ScheduleBlock[], courses: ReadonlyMap<string, string>, fixed: PreservedStudyBlock[] = []) {
  const entries = [
    ...blocks.map(b => ({ course: courses.get(b.task_id)!, start: instant(b.start), end: instant(b.end), isNew: true })),
    ...fixed.map(b => ({ course: b.course_id, start: instant(b.start), end: instant(b.end), isNew: false })),
  ].sort((a, b) => a.start - b.start);
  let run = empty;
  for (const b of entries) {
    if (b.start < run.end && b.isNew) return false;
    run = append(run, b.course, b.start, b.end, b.isNew);
    if (!valid(run)) return false;
  }
  return true;
}

/** Append new work chronologically, checking fixed study on both sides of each placement. */
export class StudyTimeline {
  private run = empty;
  private next = 0;
  private readonly fixed;

  constructor(preserved: PreservedStudyBlock[] = []) {
    this.fixed = preserved.map(b => ({ course: b.course_id, start: instant(b.start), end: instant(b.end) }))
      .filter(b => b.end > b.start).sort((a, b) => a.start - b.start);
  }

  advance(at: number) {
    while (this.next < this.fixed.length && this.fixed[this.next]!.start <= at) {
      const b = this.fixed[this.next++]!;
      this.run = append(this.run, b.course, b.start, b.end, false);
    }
  }

  /** A later start in this window can help only once a break ends or fixed work passes. */
  nextOpportunity(at: number, windowEnd: number) {
    return Math.min(windowEnd, ...[this.run.end, this.run.end + STEP, this.run.end + COURSE_REST,
      this.run.cooldown?.until ?? Infinity, this.fixed[this.next]?.end ?? Infinity].filter(time => time > at));
  }

  capacity(course: string, at: number, max: number) {
    const prev = this.run;
    const future = this.fixed[this.next];
    if (at < prev.end || (prev.cooldown?.course === course && at < prev.cooldown.until)) return 0;
    const available = Math.min(max, STUDY_LIMIT - (at - prev.end < STEP ? prev.study : 0),
      COURSE_LIMIT - (course === prev.course && at - prev.end < COURSE_REST ? prev.courseStudy : 0),
      (future?.start ?? Infinity) - at);
    let duration = Math.floor(available / STEP) * STEP;
    if (!future || future.start - (at + duration) >= COURSE_REST) return Math.max(0, duration);
    // When inserting just before protected work, leave enough rest on its left as well.
    for (; duration > 0; duration -= STEP) {
      let trial = append(prev, course, at, at + duration, true);
      for (let i = this.next; i < this.fixed.length; i++) {
        const b = this.fixed[i]!;
        if (b.start - trial.end >= COURSE_REST) break;
        trial = append(trial, b.course, b.start, b.end, false);
        if (!valid(trial) || (!trial.hasNewStudy && !trial.hasNewCourseStudy && !trial.cooldown?.includesNew)) break;
      }
      if (valid(trial)) return duration;
    }
    return 0;
  }

  place(course: string, start: number, duration: number) {
    this.run = append(this.run, course, start, start + duration, true);
  }
}
