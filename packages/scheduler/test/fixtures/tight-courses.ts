import { Course, StudyUnit, Task } from "@swan/contracts";
import type { ScheduleInput, WeeklyAvailability } from "../../src/index";

/**
 * #271 재현 입력: N과목 × M중단원, 매일 같은 시간대만 공부 가능, 첫 시험 D-days(과목마다 하루씩 뒤).
 * 기본 강도의 최초 과업 정책(packages/agent initial-task-policy)과 같은 길이를 쓴다 —
 * 학습은 중요도별 50·40·30분, 복습(1·2차)은 학습의 절반을 10분 단위로 올림·내림한 값(최소 20분).
 * 중요도는 높음 → 보통 → 낮음 순으로 돈다. 기출은 없다(학습 → 1차 → 2차 복습).
 * 이슈 표의 "필요 / 가용" 시간과 과업 수가 이 생성 규칙으로 그대로 나온다.
 */
const PRIORITIES = ["HIGH", "NORMAL", "LOW"] as const;
const LEARN = { HIGH: 50, NORMAL: 40, LOW: 30 } as const;
const REVIEW = { HIGH: 30, NORMAL: 20, LOW: 20 } as const;

export interface TightCase {
  courses: number;
  units: number;
  /** 한국 시각 시작·종료 시(24 = 자정). */
  from: number;
  to: number;
  /** 첫 시험까지 남은 날짜 수. */
  days: number;
}

const DAY = 86_400_000;

export function tightCourses({ courses: n, units: m, from, to, days }: TightCase,
  now = "2026-12-07T09:00:00+09:00"): ScheduleInput & { units: StudyUnit[] } {
  const today = Date.parse(now.slice(0, 10) + "T00:00:00+09:00");
  const examDate = (offset: number) => new Date(today + offset * DAY + 9 * 3_600_000).toISOString().slice(0, 10);
  const courses: Course[] = [];
  const tasks: Task[] = [];
  const units: StudyUnit[] = [];
  const estimatedMinutes: Record<string, number> = {};
  for (let c = 0; c < n; c++) {
    const id = `C${c + 1}`;
    const priority = PRIORITIES[c % PRIORITIES.length]!;
    courses.push(Course.parse({ course_id: id, name: id, exam_date: examDate(days + c), priority_level: priority }));
    const ids = Array.from({ length: m }, (_, i) => `${id}-${i + 1}`);
    const add = (taskId: string, activity: Task["activity"], unit: string, minutes: number, round = 1, anchor?: string) => {
      tasks.push(Task.parse({ task_id: taskId, course_id: id, series_id: unit, activity, round_no: round,
        tier: activity === "REVIEW" ? "EXTRA" : "CORE", required_unit_ids: activity === "LEARN" ? [] : ids,
        review_anchor_task_id: anchor ?? null,
        items: [{ item_id: taskId, task_id: taskId, order: 0, scope_ref: { kind: "UNIT", id: unit } }] }));
      estimatedMinutes[taskId] = minutes;
    };
    ids.forEach((u, i) => {
      units.push({ unit_id: u, chapter_id: `${id}-ch${Math.floor(i / 4) + 1}`, name: u, display_order: i });
      add(`${u}-L`, "LEARN", u, LEARN[priority]);
    });
    for (let round = 1; round <= 2; round++) {
      for (const u of ids) add(`${u}-R${round}`, "REVIEW", u, REVIEW[priority], round, round === 1 ? `${u}-L` : `${u}-R1`);
    }
  }
  const weeklyWindows: WeeklyAvailability[] = [0, 1, 2, 3, 4, 5, 6]
    .map(weekday => ({ weekday, startMinute: from * 60, endMinute: to * 60 }));
  return { now, courses, units, tasks, estimatedMinutes, windows: [], weeklyWindows, completedUnitIds: [] };
}

/** 이슈 #271 표의 조건 (위에서부터 같은 순서). */
export const ISSUE_271_CASES: (TightCase & { label: string })[] = [
  { label: "2과목 × 12단원, 매일 19–22시, D-14", courses: 2, units: 12, from: 19, to: 22, days: 14 },
  { label: "3과목 × 12단원, 매일 19–23시, D-14", courses: 3, units: 12, from: 19, to: 23, days: 14 },
  { label: "3과목 × 12단원, 매일 19–22시, D-14", courses: 3, units: 12, from: 19, to: 22, days: 14 },
  { label: "3과목 × 12단원, 매일 20–22시, D-14", courses: 3, units: 12, from: 20, to: 22, days: 14 },
  { label: "4과목 × 12단원, 매일 19–22시, D-14", courses: 4, units: 12, from: 19, to: 22, days: 14 },
  { label: "5과목 × 15단원, 매일 18–24시, D-21", courses: 5, units: 15, from: 18, to: 24, days: 21 },
  { label: "5과목 × 15단원, 매일 19–22시, D-14", courses: 5, units: 15, from: 19, to: 22, days: 14 },
];
