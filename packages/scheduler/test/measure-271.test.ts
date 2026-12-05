import { writeFileSync } from "node:fs";
import { it } from "vitest";
import { schedule, type ScheduleStats } from "../src/index";
import { ISSUE_271_CASES, tightCourses } from "./fixtures/tight-courses";

/**
 * #271 측정용 (CI에서는 건너뜀). 이슈 표의 입력마다 계산 시간과 배정 엔진 호출 수를 출력한다.
 *   MEASURE_271=all pnpm --filter @swan/scheduler exec vitest run test/measure-271.test.ts
 *   MEASURE_271=2,4 MEASURE_DUMP=/tmp/out ...   # 일부 조건만, 결과 JSON 저장
 */
it.skipIf(!process.env.MEASURE_271)("#271 계산 시간·호출 수 측정", () => {
  const only = process.env.MEASURE_271 === "all" ? undefined : process.env.MEASURE_271!.split(",").map(Number);
  process.stderr.write("\n| 입력 | 과업 | 필요 | 보류 | 계산 시간 | 전체 재배치 | 복습 끼워 보기 |\n| --- | --- | --- | --- | --- | --- | --- |");
  ISSUE_271_CASES.forEach((c, i) => {
    if (only && !only.includes(i)) return;
    const input = tightCourses(c);
    const need = input.tasks.reduce((sum, t) => sum + input.estimatedMinutes[t.task_id]!, 0) / 60;
    const stats: ScheduleStats = { allocations: 0, reviewFits: 0 };
    const started = performance.now();
    const result = schedule(input, stats);
    const seconds = (performance.now() - started) / 1000;
    process.stderr.write(`\n| ${c.label} | ${input.tasks.length} | ${need.toFixed(1)}h | ${result.unplaced.length} | ` +
      `${seconds.toFixed(2)}초 | ${stats.allocations} | ${stats.reviewFits} |`);
    if (process.env.MEASURE_DUMP) writeFileSync(`${process.env.MEASURE_DUMP}/case-${i}.json`, JSON.stringify(result, null, 1));
  });
  process.stderr.write("\n");
}, 3_600_000);
