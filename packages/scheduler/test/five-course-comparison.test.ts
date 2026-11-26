import { describe, expect, it } from "vitest";
import { schedule, type ScheduleResult } from "../src/index";
import { schedule as original } from "./fixtures/baseline-909b0e9";
import { fiveCourses } from "./fixtures/five-courses";

const day = (stamp: string) => Math.floor((Date.parse(stamp) + 9 * 3_600_000) / 86_400_000);
const anchors = [[0, 0], [10, 3], [43, 8], [82, 12], [377, 27]] as const;
function gap(days: number) {
  for (let i = 1; i < anchors.length; i++) {
    const [x, y] = anchors[i]!;
    const [prev, base] = anchors[i-1]!;
    if (days <= x) return Math.round(base + (Math.max(days, 0) - prev) * (y-base)/(x-prev));
  }
  return 27;
}
function measure(input: ReturnType<typeof fiveCourses>, result: ScheduleResult) {
  const starts = new Map<string, number>(), ends = new Map<string, number>();
  for (const b of result.blocks) {
    starts.set(b.task_id, Math.min(starts.get(b.task_id) ?? Infinity, day(b.start)));
    ends.set(b.task_id, Math.max(ends.get(b.task_id) ?? -Infinity, day(b.end)));
  }
  const courses = new Map(input.courses.map(c => [c.course_id, c]));
  const reviews = input.tasks.filter(t => t.activity === "REVIEW" && starts.has(t.task_id));
  const offsets: number[] = [];
  for (const t of reviews) {
    const from = ends.get(t.review_anchor_task_id!);
    if (from === undefined) continue;
    const days = day(courses.get(t.course_id)!.exam_date + "T00:00:00+09:00") - from;
    const remaining = input.tasks.filter(o => o.activity === "REVIEW" && o.series_id === t.series_id && o.round_no >= t.round_no).length;
    const target = from + (t.round_no === 1 ? gap(days) : Math.round(days / (remaining+1)));
    offsets.push(Math.abs(starts.get(t.task_id)! - target));
  }
  return { core: input.tasks.filter(t => t.tier === "CORE" && starts.has(t.task_id)).length,
    reviews: reviews.length, round1: reviews.filter(t => t.round_no === 1).length,
    round2: reviews.filter(t => t.round_no === 2).length, onTarget: offsets.filter(e => e === 0).length,
    unknownAnchor: reviews.length - offsets.length, totalDayError: offsets.reduce((a,b) => a+b,0) };
}

describe("동일한 가상 학생의 5과목 시간표 비교", () => {
  it("5과목 23개 중단원마다 독립된 1차·2차 복습 후보를 공급한다", () => {
    const input = fiveCourses();
    expect(input.courses).toHaveLength(5);
    expect(input.units).toHaveLength(23);
    expect(input.tasks.filter(t => t.activity === "LEARN")).toHaveLength(23);
    expect(input.tasks.filter(t => t.activity === "RECALL")).toHaveLength(3);
    const reviews = input.tasks.filter(t => t.activity === "REVIEW");
    expect(reviews).toHaveLength(46);
    for (const { unit_id } of input.units) {
      const rounds = reviews.filter(t => t.series_id === unit_id);
      expect(rounds.map(t => [t.round_no, t.task_id, t.review_anchor_task_id])).toEqual([
        [1, unit_id + "-R1", unit_id + "-L"],
        [2, unit_id + "-R2", unit_id + "-R1"],
      ]);
      for (const task of rounds) {
        expect(task.items.map(i => i.scope_ref)).toEqual([{ kind: "UNIT", id: unit_id }]);
      }
    }
  });

  it.each([Infinity, 80, 60])("가용 구간 상한 %s분", (cap) => {
    const input = fiveCourses(cap);
    const before = original(input);
    const after = schedule(input);
    const withoutChapters = schedule({ ...input, units: [] } as typeof input);
    const firstStart = (r: ScheduleResult) => new Map(r.blocks.filter(b => b.split_index === 0).map(b => [b.task_id, Date.parse(b.start)]));
    const withCycle = firstStart(after), withoutCycle = firstStart(withoutChapters);
    const delayed = input.tasks.filter(t => {
      const was = withoutCycle.get(t.task_id);
      return was !== undefined && (withCycle.get(t.task_id) ?? Infinity) > was;
    }).map(t => t.task_id);
    console.info(JSON.stringify({ cap: Number.isFinite(cap) ? cap : "전체", baseline: measure(input, before),
      current: measure(input, after), delayedByChapterRotation: delayed,
      baselineSchedule: before.blocks, currentSchedule: after.blocks }));
    expect(schedule(input)).toEqual(after);
    if (!Number.isFinite(cap)) {
      expect(measure(input, before)).toEqual({
        core: 26, reviews: 45, round1: 23, round2: 22, onTarget: 11, unknownAnchor: 0, totalDayError: 65,
      });
    }
    const occupied = new Set(after.blocks.map(b => b.task_id));
    expect(after.unplaced.every(h => !occupied.has(h.task_id))).toBe(true);
    expect(occupied.size + after.unplaced.length).toBe(input.tasks.length);
  });
});
