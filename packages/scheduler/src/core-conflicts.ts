import type { Task } from "@swan/contracts";
import type { ScheduleInput, SchedulePlan, ScheduleResult } from "./index";
import { searchBudget, type WorkMeter } from "./budget";

const importance = { LOW: 0, NORMAL: 1, HIGH: 2 } as const;

/**
 * #271 핵심 교환 시도(배정 엔진 전체 재실행) 횟수 상한. 대표 후보만 시도한 뒤에도 이 수나 일의 양 상한(budget.ts)을
 * 넘으면 그때까지 찾은 가장 좋은 안을 쓴다.
 * 구현 가정: 밀리초가 아니라 횟수로 자른다 — 기기 속도와 관계없이 같은 입력이면 같은 결과다.
 * 대표화 뒤 시도 수는 (보류된 핵심 종류) × (배정된 핵심 종류 × 2) 정도라 보통 이 상한에 닿지 않는다.
 */
export const MAX_CORE_SWAP_TRIALS = 48;

/**
 * 같은 과목·활동·차수·등급·길이·선행 단원의 학습·기출은 서로 바꿔도 배정 결과가 대칭이다(중단원 ID만 다름).
 * 복습은 기준 과업과 교차 순서가 단원마다 달라 대칭이 아니므로 각자 따로 본다.
 */
function swapClass(task: Task, minutes: number | undefined): string {
  if (task.activity === "REVIEW") return `task:${task.task_id}`;
  return JSON.stringify([task.course_id, task.activity, task.round_no, task.tier, minutes ?? null, [...task.required_unit_ids].sort()]);
}

/** 선행조건·용량 판정은 두 안 모두 같은 배정 엔진이 수행한다. */
export function resolveCoreConflicts(
  input: ScheduleInput,
  allocate: (promote?: string, defer?: string) => SchedulePlan,
  meter?: WorkMeter,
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
  const classOf = (task: Task) => swapClass(task, input.estimatedMinutes[task.task_id]);

  // 한 번의 교환으로 핵심을 더 많이 살리거나 더 높은 우선순위를 보존할 수 있는지 먼저 본다.
  // 교환으로 밀린 과업 이외의 핵심까지 잃는 안은 선택지로 제시하지 않는다.
  let tied: ScheduleResult["conflict"];
  let best = plan;
  let bestGain = 0;
  let bestPriorityGain = 0;
  const baseline = placed(plan);
  // #271 대표 후보만 시도한다 (구현 가정).
  // - 보류된 쪽: 같은 종류(swapClass)에서 처음 하나. 대칭이라 나머지는 같은 이득을 내고, 원래도 처음 것이 뽑혔다.
  // - 배정된 쪽: 같은 종류에서 처음과 마지막 하나씩. 앞에 끼워 넣어도 아무것도 잃지 않는 교환은 처음 것과 같은 이득을 내고,
  //   한 과업을 잃는 교환은 그 종류의 마지막(마감 쪽으로 가장 늦게 밀리는) 과업이 밀릴 때만 "밀린 과업 = 교환 상대"를 만족한다.
  const seen = new Set<string>();
  const candidates = core.filter(t => !baseline.has(t.task_id) && !seen.has(classOf(t)) && !!seen.add(classOf(t)));
  const incumbentsByClass = new Map<string, Task[]>();
  for (const t of core) {
    if (!baseline.has(t.task_id)) continue;
    const group = incumbentsByClass.get(classOf(t)) ?? [];
    group.push(t);
    incumbentsByClass.set(classOf(t), group);
  }
  const representatives = new Set([...incumbentsByClass.values()].flatMap(group => [group[0]!, group.at(-1)!]));
  const incumbents = core.filter(t => representatives.has(t));
  let trials = 0;
  const exhausted = searchBudget(meter);
  search: for (const candidate of candidates) {
    for (const incumbent of incumbents) {
      if (trials++ >= MAX_CORE_SWAP_TRIALS || exhausted()) break search;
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
