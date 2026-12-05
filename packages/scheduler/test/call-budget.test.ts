import { describe, expect, it } from "vitest";
import { schedule, MAX_BLOCK_MINUTES, type ScheduleInput, type ScheduleResult, type ScheduleStats } from "../src/index";
import { searchBudget } from "../src/budget";
import { ISSUE_271_CASES, tightCourses } from "./fixtures/tight-courses";

/**
 * #271 가용시간이 빠듯한 입력에서 배정 엔진 재실행 횟수가 폭증하지 않는지 확인한다.
 * 시간은 기기마다 달라 검사하지 않고, 결정적인 호출 수로 검사한다.
 * 수정 전(main 8c0bb73) 전체 재배치 횟수: 3과목 19–22시 233회, 4과목 918회, 5과목 19–22시 2,973회.
 */
const run = (input: ScheduleInput) => {
  const stats: ScheduleStats = { allocations: 0, reviewFits: 0 };
  const result = schedule(input, stats);
  return { result, stats };
};

function expectValidPlan(input: ScheduleInput, result: ScheduleResult) {
  const now = Date.parse(input.now);
  const deadline = new Map(input.courses.map(c => [c.course_id, Date.parse(c.exam_date + "T00:00:00+09:00")]));
  const courseOf = new Map(input.tasks.map(t => [t.task_id, t.course_id]));
  let previousEnd = -Infinity;
  for (const block of [...result.blocks].sort((a, b) => Date.parse(a.start) - Date.parse(b.start))) {
    const start = Date.parse(block.start), end = Date.parse(block.end);
    expect(start).toBeGreaterThanOrEqual(now); // 지난 시간 제외
    expect(start).toBeGreaterThanOrEqual(previousEnd); // 겹치지 않음
    expect((end - start) / 60_000).toBeLessThanOrEqual(MAX_BLOCK_MINUTES); // 블록 최대 60분
    expect(end).toBeLessThanOrEqual(deadline.get(courseOf.get(block.task_id)!)!); // 시험일 0시 전
    previousEnd = end;
  }
  // 배정되지 않은 과업은 모두 보류 후보로 돌려준다.
  const placed = new Set(result.blocks.map(b => b.task_id));
  const held = new Set(result.unplaced.map(h => h.task_id));
  for (const t of input.tasks) expect(placed.has(t.task_id) || held.has(t.task_id)).toBe(true);
}

describe("#271 빠듯한 가용시간에서 배정 엔진 호출 수 상한", () => {
  const cases = [
    { index: 2, maxAllocations: 120, maxReviewFits: 30_000 }, // 3과목 × 12단원, 매일 19–22시, D-14
    { index: 4, maxAllocations: 120, maxReviewFits: 30_000 }, // 4과목 × 12단원, 매일 19–22시, D-14
    { index: 6, maxAllocations: 260, maxReviewFits: 30_000 }, // 5과목 × 15단원, 매일 19–22시, D-14
  ];
  for (const { index, maxAllocations, maxReviewFits } of cases) {
    const c = ISSUE_271_CASES[index]!;
    it(`${c.label}: 보류가 생겨도 결과를 돌려주고 재배치 ${maxAllocations}회 이내`, () => {
      const input = tightCourses(c);
      const { result, stats } = run(input);
      expect(result.unplaced.length).toBeGreaterThan(0);
      expect(stats.allocations).toBeLessThanOrEqual(maxAllocations);
      expect(stats.reviewFits).toBeLessThanOrEqual(maxReviewFits);
      expectValidPlan(input, result);
    }, 120_000);
  }

  it("같은 입력이면 같은 결과 (예산은 시간이 아니라 횟수·일의 양으로 자른다)", () => {
    const c = ISSUE_271_CASES[4]!;
    const first = run(tightCourses(c));
    const second = run(tightCourses(c));
    expect(second.result).toEqual(first.result);
    expect(second.stats).toEqual(first.stats);
  }, 120_000);
});

describe("searchBudget", () => {
  it("시작 뒤 쓴 일의 양이 상한에 닿으면 멈추라고 알린다", () => {
    const meter = { used: 1_000 };
    const exhausted = searchBudget(meter, 500);
    expect(exhausted()).toBe(false);
    meter.used += 499;
    expect(exhausted()).toBe(false);
    meter.used += 1;
    expect(exhausted()).toBe(true);
  });
  it("측정기가 없으면 멈추지 않는다", () => {
    expect(searchBudget(undefined, 0)()).toBe(false);
  });
});
