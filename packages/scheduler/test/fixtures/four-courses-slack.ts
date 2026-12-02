import { Course, StudyUnit, Task } from "@swan/contracts";
import type { ScheduleInput, WeeklyAvailability } from "../../src/index";

/**
 * #230 재현 입력: 4과목·시험 12/21~23·강도 기본(중단원마다 1·2차 복습)·가용시간 넉넉함.
 * 에이전트 기본값(학습 60분·복습 30분, #184)과 같은 길이를 쓴다. 기출은 두 과목만 60분 한 회분.
 * 주간 가용 10:00~24:00(840분)에서 요일별 수업을 빼 하루 420~840분이 남는다.
 *   월 660 · 화 420 · 수 510 · 목 420 · 금 690 · 토 840 · 일 840
 */
const COURSES = [
  { id: "ALG", name: "선형대수", exam: "2026-12-21", end: "2026-12-21T12:00:00+09:00", priority: "HIGH", units: 8, paper: true },
  { id: "STA", name: "통계학", exam: "2026-12-22", end: "2026-12-22T11:00:00+09:00", priority: "NORMAL", units: 10, paper: false },
  { id: "ECO", name: "경제학원론", exam: "2026-12-22", end: "2026-12-22T16:00:00+09:00", priority: "NORMAL", units: 6, paper: true },
  { id: "PSY", name: "심리학개론", exam: "2026-12-23", end: "2026-12-23T12:00:00+09:00", priority: "LOW", units: 12, paper: false },
] as const;

/** 요일(0=일)별 수업 [시작분, 종료분]. */
const CLASSES: Record<number, [number, number][]> = {
  1: [[13 * 60, 16 * 60]],
  2: [[10 * 60, 17 * 60]],
  3: [[10 * 60, 15 * 60 + 30]],
  4: [[10 * 60, 17 * 60]],
  5: [[10 * 60, 12 * 60 + 30]],
};

const DAY = 86_400_000;
const kstMidnight = (date: string) => Date.parse(date + "T00:00:00+09:00");

/** exams: 과목별 시험일·종료 시각을 바꿀 때 (예: 한 과목만 시험이 훨씬 이른 경우). */
export function fourCoursesWithSlack(now = "2026-11-30T09:00:00+09:00",
  exams: Partial<Record<(typeof COURSES)[number]["id"], { exam: string; end: string }>> = {}): ScheduleInput & { units: StudyUnit[] } {
  const list = COURSES.map(c => ({ ...c, ...exams[c.id] }));
  const courses = list.map(c => Course.parse({ course_id: c.id, name: c.name, exam_date: c.exam, priority_level: c.priority }));
  const tasks: Task[] = [];
  const units: StudyUnit[] = [];
  const estimatedMinutes: Record<string, number> = {};
  for (const c of list) {
    const ids = Array.from({ length: c.units }, (_, i) => `${c.id}-${i + 1}`);
    const add = (id: string, activity: Task["activity"], unit: string, minutes: number, round = 1, anchor?: string) => {
      tasks.push(Task.parse({ task_id: id, course_id: c.id, series_id: unit, activity, round_no: round,
        tier: activity === "REVIEW" ? "EXTRA" : "CORE", required_unit_ids: activity === "LEARN" ? [] : ids,
        review_anchor_task_id: anchor ?? null, items: [{ item_id: id, task_id: id, order: 0,
          scope_ref: { kind: activity === "RECALL" ? "QUESTION" : "UNIT", id: unit } }] }));
      estimatedMinutes[id] = minutes;
    };
    ids.forEach((u, i) => {
      // 대단원 하나에 중단원 4개씩.
      units.push({ unit_id: u, chapter_id: `${c.id}-ch${Math.floor(i / 4) + 1}`, name: u, display_order: i });
      add(`${u}-L`, "LEARN", u, 60);
    });
    for (let round = 1; round <= 2; round++) {
      for (const u of ids) add(`${u}-R${round}`, "REVIEW", u, 30, round, round === 1 ? `${u}-L` : `${u}-R1`);
    }
    if (c.paper) add(`${c.id}-P`, "RECALL", `${c.id}-paper`, 60);
  }
  const weeklyWindows: WeeklyAvailability[] = [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, startMinute: 600, endMinute: 1440 }));
  const busy: ScheduleInput["windows"] = [];
  for (let at = kstMidnight("2026-11-29"); at < kstMidnight("2026-12-24"); at += DAY) {
    const weekday = new Date(at + 9 * 3_600_000).getUTCDay();
    for (const [from, to] of CLASSES[weekday] ?? []) {
      busy.push({ start: new Date(at + from * 60_000).toISOString(), end: new Date(at + to * 60_000).toISOString() });
    }
  }
  return {
    now, courses, units, tasks, estimatedMinutes, windows: [], weeklyWindows, busy, completedUnitIds: [],
    examEndByCourseId: Object.fromEntries(list.map(c => [c.id, c.end])),
  };
}
