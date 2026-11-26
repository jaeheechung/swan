import { describe, expect, it } from "vitest";
import { schedule, type ScheduleInput, type ScheduleResult } from "../src/index";
import { studyDayKey } from "../src/study-day";
import { schedule as original } from "./fixtures/baseline-909b0e9";
import { fiveCourses } from "./fixtures/five-courses";
import { compareRotation, variants } from "./fixtures/compare-interleaving";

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

/** Count distinct intervening units for each return in a same-day, same-course, same-chapter review run. */
function unitReturnCounts(input: ReturnType<typeof fiveCourses>, plan: ScheduleResult) {
  const units = new Map(input.units.map(u => [u.unit_id, u]));
  const tasks = new Map(input.tasks.map(t => [t.task_id, t]));
  const counts: Record<number, number> = {};
  let group = "";
  let sequence: string[] = [];
  for (const block of [...plan.blocks].sort((a, b) => Date.parse(a.start) - Date.parse(b.start))) {
    const task = tasks.get(block.task_id)!;
    const unit = task.activity === "REVIEW" && units.get(task.series_id);
    const next = unit ? JSON.stringify([studyDayKey(block.start), task.course_id, unit.chapter_id]) : "";
    if (next !== group) sequence = [];
    group = next;
    if (!unit || block.split_index !== 0) continue;
    const last = sequence.lastIndexOf(unit.unit_id);
    if (last >= 0) {
      const distance = new Set(sequence.slice(last + 1)).size;
      counts[distance] = (counts[distance] ?? 0) + 1;
    }
    sequence.push(unit.unit_id);
  }
  return counts;
}

function measure(input: ReturnType<typeof fiveCourses>, result: ScheduleResult) {
  const starts = new Map<string, number>(), ends = new Map<string, number>();
  for (const b of result.blocks) {
    starts.set(b.task_id, Math.min(starts.get(b.task_id) ?? Infinity, day(b.start)));
    ends.set(b.task_id, Math.max(ends.get(b.task_id) ?? -Infinity, Date.parse(b.end)));
  }
  const courses = new Map(input.courses.map(c => [c.course_id, c]));
  const reviews = input.tasks.filter(t => t.activity === "REVIEW" && starts.has(t.task_id));
  const offsets: number[] = [];
  for (const t of reviews) {
    const anchorEnd = ends.get(t.review_anchor_task_id!);
    if (anchorEnd === undefined) continue;
    const from = day(new Date(anchorEnd).toISOString());
    const days = day(courses.get(t.course_id)!.exam_date + "T00:00:00+09:00") - from;
    const remaining = input.tasks.filter(o => o.activity === "REVIEW" && o.series_id === t.series_id && o.round_no >= t.round_no).length;
    const target = from + (t.round_no === 1 ? gap(days) : Math.round(days / (remaining+1)));
    offsets.push(Math.abs(starts.get(t.task_id)! - target));
  }
  return { core: input.tasks.filter(t => t.tier === "CORE" &&
    (ends.get(t.task_id) ?? Infinity) <= Date.parse(courses.get(t.course_id)!.exam_date + "T00:00:00+09:00")).length,
    reviews: reviews.length, round1: reviews.filter(t => t.round_no === 1).length,
    round2: reviews.filter(t => t.round_no === 2).length, onTarget: offsets.filter(e => e === 0).length,
    unknownAnchor: reviews.length - offsets.length, totalDayError: offsets.reduce((a,b) => a+b,0) };
}

/** Check each placement against the real calendar, including plans rebuilt for a HIGH reservation. */
function verifyCalendar(input: ScheduleInput, plan: ScheduleResult) {
  const tasks = new Map(input.tasks.map(t => [t.task_id, t]));
  const deadlines = new Map(input.courses.map(c => [c.course_id, Date.parse(c.exam_date + "T00:00:00+09:00")]));
  const first = new Map<string, number>(), last = new Map<string, number>(), minutes = new Map<string, number>();
  let priorEnd = -Infinity, consecutive = 0, priorCourse = "", sameCourse = 0;
  const returnAt = new Map<string, number>();
  for (const block of [...plan.blocks].sort((a, b) => Date.parse(a.start) - Date.parse(b.start))) {
    const task = tasks.get(block.task_id)!;
    const start = Date.parse(block.start), end = Date.parse(block.end);
    expect(end).toBeGreaterThan(start);
    expect(start).toBeGreaterThanOrEqual(priorEnd);
    expect(end).toBeLessThanOrEqual(deadlines.get(task.course_id)!);
    expect(input.windows.some(w => Date.parse(w.start) <= start && end <= Date.parse(w.end))).toBe(true);
    if (start - priorEnd >= 600_000) consecutive = 0;
    const length = (end - start) / 60_000;
    expect(length % 10).toBe(0);
    consecutive += length;
    expect(consecutive).toBeLessThanOrEqual(60);
    expect(start).toBeGreaterThanOrEqual(returnAt.get(task.course_id) ?? -Infinity);
    if (start - priorEnd >= 60 * 60_000 || priorCourse !== task.course_id) sameCourse = 0;
    sameCourse += length;
    expect(sameCourse).toBeLessThanOrEqual(120);
    if (sameCourse === 120) returnAt.set(task.course_id, end + 60 * 60_000);
    priorCourse = task.course_id;
    priorEnd = end;
    if (!first.has(task.task_id)) first.set(task.task_id, start);
    last.set(task.task_id, end);
    minutes.set(task.task_id, (minutes.get(task.task_id) ?? 0) + length);
  }
  for (const [id, start] of first) {
    const t = tasks.get(id)!;
    expect(minutes.get(id)).toBe(Math.ceil(input.estimatedMinutes[id]! / 10) * 10);
    for (const p of input.tasks.filter(p => p.course_id === t.course_id && p.round_no === 1)) {
      if ((t.activity !== "LEARN" && p.activity === "LEARN") || (t.activity === "REVIEW" && p.activity === "RECALL"))
        expect(last.get(p.task_id) ?? Infinity).toBeLessThanOrEqual(start);
    }
    if (t.review_anchor_task_id) expect(last.get(t.review_anchor_task_id) ?? Infinity).toBeLessThanOrEqual(start);
  }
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

  it("복귀 전의 서로 다른 중단원 수를 집계하고, 분할 조각과 날짜·활동 경계를 반영한다", () => {
    const input = fiveCourses();
    const steps: [string, number, string][] = [
      ["CAL-1-R1", 0, "01T10:00"], ["CAL-1-R1", 1, "01T10:20"],
      ["CAL-2-R1", 0, "01T10:30"], ["CAL-3-R1", 0, "01T10:40"],
      ["CAL-1-R2", 0, "01T11:00"], ["CAL-1-L", 0, "01T11:20"],
      ["CAL-2-R2", 0, "01T12:00"], ["FIN-1-R1", 0, "01T12:10"], ["FIN-1-R2", 0, "02T10:00"],
    ];
    const blocks = steps.map(([task_id, split_index, stamp]) => {
      const start = "2026-12-" + stamp + ":00+09:00";
      return { task_id, split_index, start, end: new Date(Date.parse(start) + 600_000).toISOString() };
    });
    expect(unitReturnCounts(input, { blocks, unplaced: [] })).toEqual({ 2: 1 });
  });

  it("상위 조건이 같은 A·B·C에서 세 교차 조건을 구별한다", () => {
    const units = ["A", "B", "C"];
    expect(variants.adjacent(units, ["B", "A"])).toBe("A");
    expect(variants.one(units, ["B", "A"])).toBe("C");
    expect(variants.upToTwo(units, ["B", "A"])).toBe("B");
    expect(variants.upToTwo(units, ["B", "B", "A"])).toBe("C");
    const input = fiveCourses();
    const tasks = input.tasks.filter(t => t.course_id === "CAL" && t.activity === "REVIEW" &&
      t.round_no === 1 && ["CAL-1", "CAL-2", "CAL-3"].includes(t.series_id))
      .map(t => ({ ...t, required_unit_ids: [], review_anchor_task_id: null }));
    const run = compareRotation({ ...input, tasks }, variants.one);
    expect(run.searchTies).toBeGreaterThan(0);
    expect(run.retainedTies).toBeGreaterThan(0);
  });

  it.each([Infinity, 80, 60])("가용 구간 상한 %s분", (cap) => {
    const input = fiveCourses(cap);
    const before = original(input);
    const one = compareRotation(input, variants.one);
    const after = one.plan;
    const comparison = {
      adjacent: compareRotation(input, variants.adjacent),
      one,
      upToTwo: compareRotation(input, variants.upToTwo),
    };
    const strategies = Object.fromEntries(Object.entries(comparison).map(([name, { plan, searchTies, retainedTies }]) => {
      verifyCalendar(input, plan);
      return [name, { ...measure(input, plan), searchTies, retainedTies, unitReturnCounts: unitReturnCounts(input, plan) }];
    }));
    const withoutChapters = schedule({ ...input, units: [] } as typeof input);
    const firstStart = (r: ScheduleResult) => new Map(r.blocks.filter(b => b.split_index === 0).map(b => [b.task_id, Date.parse(b.start)]));
    const withCycle = firstStart(after), withoutCycle = firstStart(withoutChapters);
    const delayed = input.tasks.filter(t => {
      const was = withoutCycle.get(t.task_id);
      return was !== undefined && (withCycle.get(t.task_id) ?? Infinity) > was;
    }).map(t => t.task_id);
    console.info(JSON.stringify({ cap: Number.isFinite(cap) ? cap : "전체", baseline: measure(input, before),
      current: measure(input, after), withoutChapters: measure(input, withoutChapters), delayedByChapterRotation: delayed, strategies,
      unitReturnCounts: { baseline: unitReturnCounts(input, before), current: unitReturnCounts(input, after),
        withoutChapters: unitReturnCounts(input, withoutChapters) },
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
  }, 30_000);
});
