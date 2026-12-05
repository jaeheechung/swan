import type { Task } from "@swan/contracts";
import type { ScheduleBlock, ScheduleInput, ScheduleResult } from "./index";
import { paceDay, paceDayStart } from "./daily-pace";
import { completionTimes, koreaDay, reviewAnchor, reviewTargetDay } from "./review-target";
import { reviewFitter, type Allocate } from "./review-spacing";
import { REVIEW_SEARCH_WORK_LIMIT, searchBudget, type WorkMeter } from "./budget";

/**
 * #271 마지막 차수 고르기에서 복습을 다른 날에 끼워 보는 횟수 상한. 시간이 아니라 횟수(와 budget.ts의 일의 양)로 잘라
 * 같은 입력이면 같은 결과다.
 * 구현 가정: 이슈 표의 입력에서는 이 단계가 많아야 수십 번 끼워 본다.
 */
export const MAX_LEVELING_FITS = 10_000;

const timeOrder =(a: ScheduleBlock, b: ScheduleBlock) => Date.parse(a.start) - Date.parse(b.start);
const minutesOf = (b: ScheduleBlock) => (Date.parse(b.end) - Date.parse(b.start)) / 60_000;

/**
 * #230 보류 없이 모두 배정했을 때 마지막 차수 복습을 다른 학습일로 옮겨 날짜별 배정 분을 고르게 한다.
 * 하루 상한(dailyPace)과 따로 적용한다 — 학습·기출이 모두 끝나 2차만 남은 재계획에서도 쓴다.
 *
 * 구현 가정: 균등 분배가 §3 목표일보다 앞서는 경우는 "뒤에 이어지는 복습이 없는 2차 이상 복습"을 옮길 때뿐이다.
 * 1차·중간 차수는 옮기지 않아 다음 차수의 목표일이 바뀌지 않는다.
 * - 늦추는 쪽은 시험 마감 전이면 제한이 없다. 직전 복습과의 간격이 길어질 뿐이고(확대 간격은 균등 간격보다
 *   불리하지 않음, 부록 A.1) 시험 직전 빈 날이 마지막 복습으로 채워진다.
 * - 당기는 쪽은 직전 복습 완료일 + ⌈(목표일 − 직전 복습 완료일) / 2⌉일까지만 허용한다. 계획한 간격의 절반은 남긴다.
 *   목표일을 모르면 당기지 않는다.
 * 옮긴 뒤 도착일의 배정 분이 출발일보다 적을 때만 옮긴다(Σ 배정 분² 감소). 도착일은 가장 덜 찬 날,
 * 같으면 목표일에 가까운 날, 그다음 이른 날이다.
 * 시험 마감·가용시간·선행조건·60분 연속·같은 과목 120분 제한은 배치 함수와 respectsStudyLimits가 그대로 검사한다.
 */
export function levelFinalReviews(input: ScheduleInput, plan: ScheduleResult, allocate: Allocate, meter?: WorkMeter): ScheduleResult {
  const exhausted = searchBudget(meter, REVIEW_SEARCH_WORK_LIMIT);
  const { fit: fitReview, validCalendar } = reviewFitter(input, allocate);
  let fits = 0;
  const fit: typeof fitReview = (...args) => {
    fits++;
    return fitReview(...args);
  };
  const byId = new Map(input.tasks.map((t) => [t.task_id, t]));
  const courses = new Map(input.courses.map((c) => [c.course_id, c]));
  const anchors = new Set(input.tasks.filter((t) => t.activity === "REVIEW").map((t) => reviewAnchor(t, input.tasks)));
  const movable = (t: Task | undefined): t is Task => !!t && t.activity === "REVIEW" && t.tier !== "CORE" &&
    t.round_no >= 2 && t.remaining_percent > 0 && !anchors.has(t.task_id) && courses.has(t.course_id);
  const now = Date.parse(input.now);
  const days = new Set<number>();
  for (const w of input.windows) {
    for (let day = paceDay(Date.parse(w.start)); day <= paceDay(Date.parse(w.end) - 1); day++) days.add(day);
  }
  const ordered = [...days].sort((a, b) => a - b);
  let blocks = plan.blocks;
  // 각 이동은 Σ 배정 분²을 줄인다. 분할 조각이 날을 넘는 드문 경우를 위해 횟수 상한도 둔다.
  for (let moves = 0; moves < plan.blocks.length * 4; moves++) {
    const load = new Map<number, number>();
    const first = new Map<string, number>();
    const length = new Map<string, number>();
    for (const b of blocks) {
      const day = paceDay(Date.parse(b.start));
      load.set(day, (load.get(day) ?? 0) + minutesOf(b));
      if (b.split_index === 0) first.set(b.task_id, day);
      length.set(b.task_id, (length.get(b.task_id) ?? 0) + minutesOf(b));
    }
    const ends = completionTimes(input.tasks, input.completedTaskEnds, blocks);
    // 과목의 학습·기출이 끝난 뒤에만 복습을 둔다 (선행조건).
    const firstPassEnd = new Map<string, number>();
    for (const t of input.tasks) {
      if (t.activity === "REVIEW") continue;
      firstPassEnd.set(t.course_id, Math.max(firstPassEnd.get(t.course_id) ?? -Infinity, ends.get(t.task_id) ?? -Infinity));
    }
    const dayOf = (t: Task) => first.get(t.task_id)!;
    const candidates = [...first.keys()].map((id) => byId.get(id)).filter(movable)
      .sort((a, b) => load.get(dayOf(b))! - load.get(dayOf(a))! || dayOf(b) - dayOf(a) || a.task_id.localeCompare(b.task_id));
    let moved = false;
    for (const task of candidates) {
      const from = dayOf(task), size = length.get(task.task_id)!;
      const course = courses.get(task.course_id)!;
      const deadline = Date.parse(course.exam_date + "T00:00:00+09:00");
      const anchorEnd = ends.get(reviewAnchor(task, input.tasks) ?? "");
      const target = reviewTargetDay(task, input.tasks, ends, course.exam_date);
      // paceDay와 koreaDay는 같은 날짜 번호를 쓴다 (06:00~다음 날 06:00 = 그 날짜).
      const earliest = target === undefined || anchorEnd === undefined ? from + 1
        : koreaDay(anchorEnd) + Math.ceil((target - koreaDay(anchorEnd)) / 2);
      const floor = Math.max(now, anchorEnd ?? -Infinity, firstPassEnd.get(task.course_id) ?? -Infinity);
      const near = (day: number) => Math.abs(day - (target ?? from));
      const targets = ordered.filter((day) => day !== from && day >= earliest && paceDayStart(day) < deadline &&
        (load.get(day) ?? 0) + size < load.get(from)!)
        .sort((a, b) => (load.get(a) ?? 0) - (load.get(b) ?? 0) || near(a) - near(b) || a - b);
      if (!targets.length) continue;
      const others = blocks.filter((b) => b.task_id !== task.task_id).sort(timeOrder);
      for (const day of targets) {
        // #271 고른 분배는 선택 단계다. 끼워 보기 예산을 다 쓰면 지금까지 옮긴 유효한 시간표를 쓴다.
        if (fits >= MAX_LEVELING_FITS || exhausted()) break;
        const candidate = fit(task, others, Math.max(floor, paceDayStart(day)), Math.min(deadline, paceDayStart(day + 1)));
        if (!candidate.length) continue;
        const trial = [...others, ...candidate].sort(timeOrder);
        if (!validCalendar(trial)) continue;
        blocks = trial;
        moved = true;
        break;
      }
      if (moved) break;
    }
    if (!moved) break;
  }
  return { ...plan, blocks };
}
