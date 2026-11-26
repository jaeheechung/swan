import { Course, StudyUnit, Task } from "@swan/contracts";
import type { ScheduleInput } from "../../src/index";
import fixture from "./five-courses.json";

/** 실라버스 범위에서 선정한 5과목, 23개 학습·3회 기출·37개 복습. 날짜와 시간은 가상 학생 입력이다. */
export function fiveCourses(capMinutes = Infinity): ScheduleInput & { units: StudyUnit[] } {
  const courses = fixture.courses.map(c => Course.parse({
    course_id: c.id, name: c.name, exam_date: c.exam, priority_level: c.priority,
  }));
  const tasks: Task[] = [];
  const scope: StudyUnit[] = [];
  const estimatedMinutes: Record<string, number> = {};
  for (const c of fixture.courses) {
    const units = c.units.map((_, i) => c.id + "-" + (i + 1));
    function add(id: string, activity: Task["activity"], unit: string, minutes: number, round = 1, anchor?: string) {
      tasks.push(Task.parse({ task_id: id, course_id: c.id, series_id: unit, activity, round_no: round,
        tier: activity === "REVIEW" ? "EXTRA" : "CORE", required_unit_ids: activity === "LEARN" ? [] : units,
        review_anchor_task_id: anchor ?? null, items: [{ item_id: id, task_id: id, order: 0,
          scope_ref: { kind: activity === "RECALL" ? "QUESTION" : "UNIT", id: unit } }],
      }));
      estimatedMinutes[id] = minutes;
    }
    c.units.forEach((unitData, i) => {
      const u = units[i]!;
      scope.push({ unit_id: u, chapter_id: c.id + "-" + unitData[0], name: String(unitData[1]), display_order: i });
      add(u + "-L", "LEARN", u, Number(unitData[2]));
      for (let r = 1; r <= Number(unitData[3]); r++) {
        add(u + "-R" + r, "REVIEW", u, 20, r, u + (r === 1 ? "-L" : "-R" + (r - 1)));
      }
    });
    if (c.paper) add(c.id + "-P", "RECALL", c.id + "-paper", c.paper);
  }
  const windows = fixture.windows.map(w => ({
    start: w.start, end: new Date(Math.min(Date.parse(w.end), Date.parse(w.start) + capMinutes * 60_000)).toISOString(),
  }));
  return { now: fixture.now, courses, units: scope, tasks, estimatedMinutes, windows, completedUnitIds: [] };
}
