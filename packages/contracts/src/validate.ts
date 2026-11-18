/**
 * 공통 스키마의 "코드가 검증한다" 규칙 — 명세 §8.3.3, §8.4, §8.5, §8.6
 *
 * zod 스키마(schemas.ts)는 객체 하나의 형태를 검증하고,
 * 이 파일은 객체 사이의 참조·소속·중복을 검증합니다.
 * LLM 출력(F02·F03·F04·F09)은 저장·스케줄러 전달 전에 반드시 이 검증을 통과해야 합니다.
 */
import type { Chapter, Course, ProblemSet, QuestionItem, StudyUnit, Task } from "./schemas";

export interface PlanData {
  courses: Course[];
  chapters: Chapter[];
  units: StudyUnit[];
  problemSets: ProblemSet[];
  questions: QuestionItem[];
  tasks: Task[];
}

export type IssueCode =
  | "DUPLICATE_ID"
  | "MISSING_REF"
  | "CROSS_COURSE_REF"
  | "DUPLICATE_QUESTION"
  | "DUPLICATE_SERIES_ROUND"
  | "ITEM_TASK_MISMATCH";

export interface ValidationIssue {
  code: IssueCode;
  message: string;
  /** 문제가 된 객체의 ID */
  id: string;
}

/** 문항 수 (§8.4 question_count, 파생값): 중복 제거 후 문항 수 */
export function questionCount(problemSetId: string, questions: QuestionItem[]): number {
  return new Set(questions.filter((q) => q.problem_set_id === problemSetId).map((q) => q.label.trim())).size;
}

export function validatePlanData(d: PlanData): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const push = (code: IssueCode, id: string, message: string) => issues.push({ code, id, message });

  const index = <T>(name: string, list: T[], key: (t: T) => string) => {
    const m = new Map<string, T>();
    for (const t of list) {
      const k = key(t);
      if (m.has(k)) push("DUPLICATE_ID", k, `${name} ID가 중복됩니다`);
      m.set(k, t);
    }
    return m;
  };

  const courses = index("Course", d.courses, (c) => c.course_id);
  const chapters = index("Chapter", d.chapters, (c) => c.chapter_id);
  const units = index("StudyUnit", d.units, (u) => u.unit_id);
  const problemSets = index("ProblemSet", d.problemSets, (p) => p.problem_set_id);
  const questions = index("QuestionItem", d.questions, (q) => q.question_id);
  const tasks = index("Task", d.tasks, (t) => t.task_id);

  /** 단원 → 챕터 → 과목. 참조가 끊기면 undefined */
  const courseOfUnit = (unitId: string) => {
    const u = units.get(unitId);
    return u ? chapters.get(u.chapter_id)?.course_id : undefined;
  };

  // 3번: Chapter / StudyUnit
  for (const ch of d.chapters) {
    if (!courses.has(ch.course_id)) push("MISSING_REF", ch.chapter_id, `Chapter의 과목(${ch.course_id})이 없습니다`);
  }
  for (const u of d.units) {
    if (!chapters.has(u.chapter_id)) push("MISSING_REF", u.unit_id, `StudyUnit의 챕터(${u.chapter_id})가 없습니다`);
  }

  // 4번: ProblemSet / QuestionItem
  for (const ps of d.problemSets) {
    if (!courses.has(ps.course_id)) push("MISSING_REF", ps.problem_set_id, `ProblemSet의 과목(${ps.course_id})이 없습니다`);
  }
  const seenLabels = new Set<string>();
  for (const q of d.questions) {
    const ps = problemSets.get(q.problem_set_id);
    if (!ps) {
      push("MISSING_REF", q.question_id, `QuestionItem의 자료(${q.problem_set_id})가 없습니다`);
      continue;
    }
    const key = `${q.problem_set_id}::${q.label.trim()}`;
    if (seenLabels.has(key)) push("DUPLICATE_QUESTION", q.question_id, `같은 자료에 문항 '${q.label}'이 중복됩니다`);
    seenLabels.add(key);
    for (const uid of q.unit_ids) {
      const c = courseOfUnit(uid);
      if (c === undefined) push("MISSING_REF", q.question_id, `문항의 관련 단원(${uid})이 없습니다`);
      else if (c !== ps.course_id) push("CROSS_COURSE_REF", q.question_id, `문항이 다른 과목의 단원(${uid})과 연결됐습니다`);
    }
  }

  // 7번: Task / TaskItem
  const seriesRound = new Set<string>();
  const itemIds = new Set<string>();
  for (const t of d.tasks) {
    if (!courses.has(t.course_id)) push("MISSING_REF", t.task_id, `Task의 과목(${t.course_id})이 없습니다`);

    const sr = `${t.series_id}::${t.round_no}`;
    if (seriesRound.has(sr)) push("DUPLICATE_SERIES_ROUND", t.task_id, `(series_id, round_no) = (${t.series_id}, ${t.round_no}) 가 중복됩니다`);
    seriesRound.add(sr);

    for (const uid of t.required_unit_ids) {
      const c = courseOfUnit(uid);
      if (c === undefined) push("MISSING_REF", t.task_id, `선행 단원(${uid})이 없습니다`);
      else if (c !== t.course_id) push("CROSS_COURSE_REF", t.task_id, `선행 단원(${uid})이 다른 과목입니다`);
    }

    if (t.review_anchor_task_id !== null && !tasks.has(t.review_anchor_task_id)) {
      push("MISSING_REF", t.task_id, `복습 기준 과업(${t.review_anchor_task_id})이 없습니다`);
    }

    for (const item of t.items) {
      if (itemIds.has(item.item_id)) push("DUPLICATE_ID", item.item_id, "TaskItem ID가 중복됩니다");
      itemIds.add(item.item_id);
      if (item.task_id !== t.task_id) push("ITEM_TASK_MISMATCH", item.item_id, `TaskItem이 다른 과업(${item.task_id})을 가리킵니다`);

      const { kind, id } = item.scope_ref;
      let c: string | undefined;
      if (kind === "UNIT") c = courseOfUnit(id);
      else {
        const q = questions.get(id);
        c = q ? problemSets.get(q.problem_set_id)?.course_id : undefined;
      }
      if (c === undefined) push("MISSING_REF", item.item_id, `범위 참조 ${kind}/${id} 가 없습니다`);
      else if (c !== t.course_id) push("CROSS_COURSE_REF", item.item_id, `범위 참조 ${kind}/${id} 가 다른 과목입니다`);
    }
  }

  return issues;
}
