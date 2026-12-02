import type { Task } from "@swan/contracts";
import type { ScheduleBlock, ScheduleInput, ScheduleResult } from "./index";
import { paceDay, paceDayStart } from "./daily-pace";
import { reviewAnchor } from "./review-target";
import { reviewFitter, type Allocate } from "./review-spacing";

const timeOrder = (a: ScheduleBlock, b: ScheduleBlock) => Date.parse(a.start) - Date.parse(b.start);
const minutesOf = (b: ScheduleBlock) => (Date.parse(b.end) - Date.parse(b.start)) / 60_000;

/**
 * #230 여유가 있을 때 마지막 차수 복습을 더 늦은 학습일로만 옮겨 날짜별 배정 분을 고르게 한다.
 *
 * 구현 가정: 균등 분배가 §3 목표일보다 앞서는 경우는 "뒤에 이어지는 복습이 없는 2차 이상 복습을 더 늦은 날로
 * 옮길 때"뿐이다. 늦추면 직전 복습과의 간격이 길어지고(확대 간격은 균등 간격보다 불리하지 않음, 부록 A.1)
 * 시험 직전 빈 날이 마지막 복습으로 채워진다. 1차·중간 차수는 옮기지 않아 다음 차수의 목표일이 바뀌지 않는다.
 * 옮긴 뒤 도착일의 배정 분이 출발일보다 적을 때만 옮긴다(Σ 배정 분² 감소). 도착일은 가장 덜 찬 날, 같으면 이른 날.
 * 시험 마감·가용시간·60분 연속·같은 과목 120분 제한은 배치 함수와 respectsStudyLimits가 그대로 검사한다.
 */
export function levelFinalReviews(input: ScheduleInput, plan: ScheduleResult, allocate: Allocate): ScheduleResult {
  const { fit, validCalendar } = reviewFitter(input, allocate);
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
    const dayOf = (t: Task) => first.get(t.task_id)!;
    const candidates = [...first.keys()].map((id) => byId.get(id)).filter(movable)
      .sort((a, b) => load.get(dayOf(b))! - load.get(dayOf(a))! || dayOf(b) - dayOf(a) || a.task_id.localeCompare(b.task_id));
    let moved = false;
    for (const task of candidates) {
      const from = dayOf(task), size = length.get(task.task_id)!;
      const deadline = Date.parse(courses.get(task.course_id)!.exam_date + "T00:00:00+09:00");
      const targets = ordered.filter((day) => day > from && paceDayStart(day) < deadline &&
        (load.get(day) ?? 0) + size < load.get(from)!)
        .sort((a, b) => (load.get(a) ?? 0) - (load.get(b) ?? 0) || a - b);
      if (!targets.length) continue;
      const others = blocks.filter((b) => b.task_id !== task.task_id).sort(timeOrder);
      for (const day of targets) {
        const candidate = fit(task, others, Math.max(now, paceDayStart(day)), Math.min(deadline, paceDayStart(day + 1)));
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
