import type { Task } from "@swan/contracts";
import type { ScheduleInput, SchedulePlan, ScheduleResult } from "./index";

const importance = { LOW: 0, NORMAL: 1, HIGH: 2 } as const;

/** 선행조건·용량 판정은 두 안 모두 같은 배정 엔진이 수행한다. */
export function resolveCoreConflicts(
  input: ScheduleInput,
  allocate: (promote?: string, defer?: string) => SchedulePlan,
): ScheduleResult {
  const plan = allocate();
  const core = input.tasks.filter(t => t.tier === "CORE" && t.remaining_percent > 0);
  const courses = new Map(input.courses.map(c => [c.course_id, c]));
  const priority = (task: Task) => importance[courses.get(task.course_id)?.priority_level ?? "NORMAL"];
  const placed = (p: SchedulePlan) => new Set(p.blocks.map(b => b.task_id));
  const compare = (a: Task, b: Task) =>
    priority(a) - priority(b) ||
    (courses.get(b.course_id)?.exam_date ?? "").localeCompare(courses.get(a.course_id)?.exam_date ?? "") ||
    b.round_no - a.round_no;

  // 한 번의 교환으로 핵심을 더 많이 살리거나 더 높은 우선순위를 보존할 수 있는지 먼저 본다.
  // 교환으로 밀린 과업 이외의 핵심까지 잃는 안은 선택지로 제시하지 않는다.
  let tied: ScheduleResult["conflict"];
  let best = plan;
  let bestGain = 0;
  let bestPriorityGain = 0;
  const baseline = placed(plan);
  for (const candidate of core.filter(t => !baseline.has(t.task_id))) {
    for (const incumbent of core.filter(t => baseline.has(t.task_id))) {
      const trial = allocate(candidate.task_id, incumbent.task_id);
      const selected = placed(trial);
      if (!selected.has(candidate.task_id)) continue;
      const lost = core.filter(t => baseline.has(t.task_id) && !selected.has(t.task_id));
      if (lost.length > 1 || (lost.length === 1 && lost[0]!.task_id !== incumbent.task_id)) continue;
      const gained = core.filter(t => !baseline.has(t.task_id) && selected.has(t.task_id));
      const gain = gained.length - lost.length;
      const priorityGain = gained.reduce((n, t) => n + priority(t), 0) - lost.reduce((n, t) => n + priority(t), 0);
      if (gain > bestGain || (gain === bestGain && priorityGain > bestPriorityGain)) {
        best = trial;
        bestGain = gain;
        bestPriorityGain = priorityGain;
      }
      if (!tied && compare(candidate, incumbent) === 0 && candidate.activity === incumbent.activity) {
        tied = { taskIds: [incumbent.task_id, candidate.task_id], options: [plan, trial] };
      }
    }
  }
  if (best !== plan) return best;
  return tied ? { ...plan, conflict: tied } : plan;
}
