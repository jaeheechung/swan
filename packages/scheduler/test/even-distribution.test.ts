import { describe, expect, it } from "vitest";
import type { Task } from "@swan/contracts";
import { schedule, type ScheduleInput, type ScheduleResult } from "../src/index";
import { dailyPace } from "../src/daily-pace";
import { respectsStudyLimits } from "../src/study-limits";
import { studyDayKey } from "../src/study-day";
import { fourCoursesWithSlack } from "./fixtures/four-courses-slack";

const DAY = 86_400_000;
const at = (stamp: string) => Date.parse(stamp);

/** 학습일(06:00 경계)별 배정 과업 수(첫 조각 기준)와 배정 분. */
function perDay(plan: ScheduleResult) {
  const days = new Map<string, { count: number; minutes: number }>();
  for (const b of plan.blocks) {
    const key = studyDayKey(b.start);
    const row = days.get(key) ?? { count: 0, minutes: 0 };
    row.minutes += (at(b.end) - at(b.start)) / 60_000;
    if (b.split_index === 0) row.count++;
    days.set(key, row);
  }
  return days;
}

function dates(from: string, to: string) {
  const out: string[] = [];
  for (let t = at(from + "T12:00:00Z"); t <= at(to + "T12:00:00Z"); t += DAY) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

/** 배치 규칙: 10분 단위·60분 블록·겹침 없음·시험 마감과 시험 당일·같은 과목 120분·선행조건. */
function expectRulesKept(input: ScheduleInput, plan: ScheduleResult) {
  const tasks = new Map(input.tasks.map(t => [t.task_id, t]));
  const courses = new Map(input.courses.map(c => [c.course_id, c]));
  const sorted = [...plan.blocks].sort((a, b) => at(a.start) - at(b.start));
  // 재계획에서 이미 마친 과업은 실제 완료 시각을 선행 종료로 쓴다.
  const ends = new Map(Object.entries(input.completedTaskEnds ?? {}).map(([id, end]) => [id, at(end)]));
  const starts = new Map<string, number>();
  let prevEnd = -Infinity;
  for (const b of sorted) {
    const start = at(b.start), end = at(b.end);
    expect(start).toBeGreaterThanOrEqual(at(input.now));
    expect(start).toBeGreaterThanOrEqual(prevEnd);
    expect((end - start) % 600_000).toBe(0);
    expect(end - start).toBeLessThanOrEqual(60 * 60_000);
    const course = courses.get(tasks.get(b.task_id)!.course_id)!;
    expect(end).toBeLessThanOrEqual(at(course.exam_date + "T00:00:00+09:00"));
    for (const c of input.courses) {
      const examStart = at(c.exam_date + "T00:00:00+09:00"), examEnd = at(input.examEndByCourseId![c.course_id]!);
      expect(end <= examStart || start >= examEnd).toBe(true);
    }
    prevEnd = end;
    starts.set(b.task_id, Math.min(starts.get(b.task_id) ?? Infinity, start));
    ends.set(b.task_id, Math.max(ends.get(b.task_id) ?? -Infinity, end));
  }
  expect(respectsStudyLimits(plan.blocks, new Map(input.tasks.map(t => [t.task_id, t.course_id])))).toBe(true);
  const firstPass = (t: Task) => input.tasks.filter(o => o.course_id === t.course_id && o.activity !== "REVIEW" &&
    (t.activity === "REVIEW" || (t.activity === "RECALL" && o.activity === "LEARN")));
  for (const t of input.tasks) {
    if (!starts.has(t.task_id)) continue;
    for (const p of firstPass(t)) expect(ends.get(p.task_id), p.task_id).toBeLessThanOrEqual(starts.get(t.task_id)!);
    if (t.review_anchor_task_id) expect(ends.get(t.review_anchor_task_id)!).toBeLessThanOrEqual(starts.get(t.task_id)!);
  }
}

describe("#230 여유가 있을 때 날짜별 고른 배치", () => {
  const input = fourCoursesWithSlack();
  const plan = schedule(input);
  const days = perDay(plan);
  // 마지막 시험(12/23 12:00 심리학) 뒤에는 남은 과목이 없어 12/23은 0개가 맞다.
  const studyDays = dates("2026-11-30", "2026-12-22");

  it("재현 입력의 모든 과업을 배정한다 (보류 0)", () => {
    expect(plan.unplaced).toEqual([]);
    expect(new Set(plan.blocks.map(b => b.task_id)).size).toBe(input.tasks.length);
  });

  it("가용시간이 있는 11/30~12/22에 0개인 날이 없다 (전: 12/8·12/12·12/13·12/18~12/22 비어 있음)", () => {
    for (const day of studyDays) expect(days.get(day)?.count ?? 0, day).toBeGreaterThan(0);
    expect(days.has("2026-12-23")).toBe(false);
  });

  it("하루 배정 수의 최대–최소 차이가 14(14개·0개) → 8 이하, 배정 분 차이가 670분 → 400분 이하로 줄어든다", () => {
    const counts = studyDays.map(d => days.get(d)?.count ?? 0);
    const minutes = studyDays.map(d => days.get(d)?.minutes ?? 0);
    expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(8);
    expect(Math.max(...minutes) - Math.min(...minutes)).toBeLessThanOrEqual(400);
  });

  it("학습 단계도 하루 상한까지만 시작해 학습이 앞 며칠에 몰리지 않는다 (전: 11/30 하루 10개·580분)", () => {
    const learnMinutes = new Map<string, number>();
    const tasks = new Map(input.tasks.map(t => [t.task_id, t]));
    for (const b of plan.blocks) {
      if (tasks.get(b.task_id)!.activity === "REVIEW") continue;
      const key = studyDayKey(b.start);
      learnMinutes.set(key, (learnMinutes.get(key) ?? 0) + (at(b.end) - at(b.start)) / 60_000);
    }
    // 상한(약 200분) + 상한 직전에 시작한 과업 하나(60분)까지만 넘을 수 있다.
    for (const minutes of learnMinutes.values()) expect(minutes).toBeLessThanOrEqual(300);
    expect(learnMinutes.size).toBeGreaterThanOrEqual(8);
  });

  it("기존 규칙(10분 단위·60분 블록·시험 당일 비우기·마감·같은 과목 120분·선행조건)을 지킨다", () => {
    expectRulesKept(input, plan);
  });

  it("재계획 시점(12/10 18:00)에 과업이 모두 남아 있어도 지난 시간을 빼고 남은 날에 고르게 둔다", () => {
    const later = fourCoursesWithSlack("2026-12-10T18:00:00+09:00");
    const replanned = schedule(later);
    expectRulesKept(later, replanned);
    const left = perDay(replanned);
    for (const day of dates("2026-12-11", "2026-12-22")) expect(left.get(day)?.count ?? 0, day).toBeGreaterThan(0);
  });
});

/** 12/10 18:00 재계획: 학습·기출·1차 복습을 모두 마치고(remaining_percent 0 + 실제 완료 시각) 2차만 남은 상태. */
function afterFirstReviews() {
  const input = fourCoursesWithSlack("2026-12-10T18:00:00+09:00");
  const order = input.courses.map(c => c.course_id);
  const completedTaskEnds: Record<string, string> = {};
  input.tasks = input.tasks.map(t => {
    if (t.activity === "REVIEW" && t.round_no === 2) return t;
    const i = order.indexOf(t.course_id);
    // 과목마다 학습·기출은 12/1~12/4, 1차는 12/6~12/9에 마쳤다고 둔다.
    completedTaskEnds[t.task_id] = t.activity === "REVIEW"
      ? `2026-12-0${6 + i}T20:00:00+09:00` : `2026-12-0${1 + i}T${t.activity === "RECALL" ? "22" : "20"}:00:00+09:00`;
    return { ...t, remaining_percent: 0 };
  });
  return { ...input, completedTaskEnds, completedUnitIds: input.units.map(u => u.unit_id) };
}

describe("#230 재계획·시험이 이른 과목", () => {
  it("학습·1차를 마치고 2차 36건만 남은 12/10 재계획에서도 12/11~각 시험 전날에 빈 날이 없다 (전: 12/12~12/15에 몰리고 12/16~12/22 비어 있음)", () => {
    const input = afterFirstReviews();
    expect(input.tasks.filter(t => t.remaining_percent > 0)).toHaveLength(36);
    const plan = schedule(input);
    expect(plan.unplaced).toEqual([]);
    expectRulesKept(input, plan);
    const days = perDay(plan);
    for (const course of input.courses) {
      // 12/11부터 그 과목 시험 전날까지 날마다 무언가가 배정된다.
      for (const day of dates("2026-12-11", new Date(at(course.exam_date + "T12:00:00Z") - DAY).toISOString().slice(0, 10)))
        expect(days.get(day)?.count ?? 0, `${course.course_id} ${day}`).toBeGreaterThan(0);
    }
    const counts = dates("2026-12-11", "2026-12-22").map(d => days.get(d)?.count ?? 0);
    expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(2);
  });

  it("한 과목만 시험이 훨씬 이르면(선형대수 12/4) 그 과목 마감까지의 수위로 상한을 정해 고른 분배가 꺼지지 않는다", () => {
    const input = fourCoursesWithSlack(undefined, { ALG: { exam: "2026-12-04", end: "2026-12-04T12:00:00+09:00" } });
    const plan = schedule(input);
    expect(plan.unplaced).toEqual([]);
    expectRulesKept(input, plan);
    const days = perDay(plan);
    for (const day of dates("2026-11-30", "2026-12-22")) expect(days.get(day)?.count ?? 0, day).toBeGreaterThan(0);
    const counts = dates("2026-12-05", "2026-12-22").map(d => days.get(d)?.count ?? 0);
    expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(8);
  });

  it("dailyPace는 마감별 수위 중 가장 큰 값을 쓴다 — 이른 마감 과목의 분량이 그 전 가용분에 맞춰진다", () => {
    const kst = (date: string) => ({ start: at(`${date}T10:00:00+09:00`), end: at(`${date}T15:00:00+09:00`) }); // 300분
    const windows = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06"].map(kst);
    const learn = (id: string, course: string) => ({ task_id: id, course_id: course, series_id: id, activity: "LEARN",
      round_no: 1, tier: "CORE", required_unit_ids: [], review_anchor_task_id: null, remaining_percent: 100,
      resume_note: null, items: [] }) as Task;
    // 이른 과목 360분은 12/3 0시 전(이틀, 600분)에 끝나야 한다 → 수위 180분. 전체 420분 / 6일만 보면 70분.
    const tasks = [...["e1", "e2", "e3", "e4", "e5", "e6"].map(id => learn(id, "early")), learn("l1", "late")];
    const minutes = Object.fromEntries(tasks.map(t => [t.task_id, 60]));
    const deadline = (id: string) => at(id === "early" ? "2026-12-03T00:00:00+09:00" : "2026-12-07T00:00:00+09:00");
    expect(dailyPace(windows, tasks, minutes, deadline)).toBe(180);
    expect(dailyPace(windows, tasks, minutes, () => Infinity)).toBe(70);
    // 이른 마감 전 가용분이 모자라면 상한을 두지 않는다.
    expect(dailyPace(windows, tasks, minutes, id => at(id === "early" ? "2026-12-02T00:00:00+09:00" : "2026-12-07T00:00:00+09:00"))).toBeUndefined();
  });
});

describe("dailyPace (하루 상한 = 물 채우기 수위)", () => {
  const kst = (date: string, from: string, to: string) => ({ start: at(`${date}T${from}:00+09:00`), end: at(`${date}T${to}:00+09:00`) });
  const tasks = (minutes: number[]) => ({
    tasks: minutes.map((_, i) => ({ task_id: `t${i}`, course_id: "c", series_id: `t${i}`, activity: i ? "REVIEW" : "LEARN",
      round_no: 1, tier: "CORE", required_unit_ids: [], review_anchor_task_id: null, remaining_percent: 100,
      resume_note: null, items: [] }) as Task),
    estimatedMinutes: Object.fromEntries(minutes.map((m, i) => [`t${i}`, m])),
  });
  const windows = [kst("2026-12-01", "10:00", "11:00"), kst("2026-12-02", "10:00", "15:00"), kst("2026-12-03", "10:00", "15:00")];

  it("가용 60·300·300분에 420분이면 60분 날은 다 쓰고 나머지 두 날은 180분씩", () => {
    const { tasks: t, estimatedMinutes } = tasks([60, 60, 60, 60, 60, 60, 60]);
    expect(dailyPace(windows, t, estimatedMinutes, () => Infinity)).toBe(180);
  });

  it("수위는 10분 단위로 올리고, 가장 넉넉한 날을 넘으면 상한을 두지 않는다", () => {
    const small = tasks([50, 50, 50, 10]); // 160분 / 3일 = 53.3분 → 60분
    expect(dailyPace(windows, small.tasks, small.estimatedMinutes, () => Infinity)).toBe(60);
    const full = tasks([60, 60, 60, 60, 60, 60, 60, 60, 60, 60, 60]);
    expect(dailyPace(windows, full.tasks, full.estimatedMinutes, () => Infinity)).toBeUndefined();
  });

  it("학습·기출이 남지 않았으면 상한이 필요 없다", () => {
    const reviews = tasks([30, 30]);
    expect(dailyPace(windows, reviews.tasks.slice(1), reviews.estimatedMinutes, () => Infinity)).toBeUndefined();
  });
});
