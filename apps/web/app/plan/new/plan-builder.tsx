"use client";
// S01 계획 만들기 — 디자인: docs/design/stone (01 과목·시간 입력 · 02 학습 범위 · 03 계획 확인)
// 1 과목·시간: 과목(돌 색 = 과목, 크기 = 중요도) + 한 주 시간표(월~일 × 0~24시)
// 2 학습 범위: 외부 AI 프롬프트 복사 → 결과 붙여넣기 → 서비스 AI 해석(F02·F03)
// 3 계획 확인: 계획 생성(F04) 후 날마다 놓인 돌
import type { ExternalOutputKind } from "@swan/agent";
import type { Chapter, Course, PriorityLevel, ProblemSet, QuestionItem, StudyUnit } from "@swan/contracts";
import Link from "next/link";
import { type PointerEvent, useEffect, useMemo, useState } from "react";
import { api, ApiError, errorText } from "@/lib/client/api";
import { type ExamTimes, examTimeBody, examTimeProblem, formatExamTimes, NO_TIMES, toExamTimes } from "@/lib/shared/exam-time";
import { examDateRange } from "@/lib/shared/exam-range";
import { emptyWeek, runsOf, SLOT_MIN, SLOTS, slotTime, toSlot, type Week, weekFromWeekly, weeklyFromWeek, weekNeedsSave } from "@/lib/shared/week-grid";
import { allHeld, examLabelSide } from "@/lib/shared/plan-result";
import type { WeeklySlot } from "@/lib/shared/weekly-availability";
import {
  daysBetween,
  formatDayKey,
  formatDday,
  formatMinutes,
  formatTime,
  formatWeekday,
  kstDateKey,
  kstDatePlus,
  kstToIso,
  minutesBetween,
  PRIORITY_LABEL,
} from "@/lib/client/format";
import { groupStudyDays } from "@/lib/client/study-days";
import type { ScheduleView } from "@/lib/server/views";
import { Stone } from "../../stone";
import SyllabusUpload, { isScopeWarning, type SyllabusLimits } from "./syllabus-upload";
import { ScopeName } from "./scope-name";
import ExamNames from "./exam-names";
import { useCourseColor, useCourseColors } from "../../course-colors";
import { CalendarPanel } from "../../calendar-sync";

const KINDS: { kind: ExternalOutputKind; title: string; hint: string }[] = [
  { kind: "SYLLABUS", title: "실라버스", hint: "실라버스 파일과 함께 다른 AI에 넣어 주세요" },
  { kind: "PSEUDO_SYLLABUS", title: "짭라버스", hint: "실라버스가 없으면 교안·학습 자료와 함께 넣어 주세요" },
  { kind: "RECALL_PROBLEM_LIST", title: "기출", hint: "연습문제 자료와 함께 넣어 주세요 (실라버스를 먼저 내세요)" },
];

/** GET /api/plan (#214) */
type PlanTargets = { ready: Course[]; needs_scope: Course[] };

type CourseScope = { chapters: Chapter[]; units: StudyUnit[]; problemSets: ProblemSet[]; questions: QuestionItem[] };

type SourceResult = {
  kind: ExternalOutputKind;
  chapters?: Chapter[];
  units?: StudyUnit[];
  problemSets?: ProblemSet[];
  questions?: QuestionItem[];
  warnings: string[];
};

const DAYS = ["월", "화", "수", "목", "금", "토", "일"];
const PRIORITY_SIZE: Record<PriorityLevel, number> = { HIGH: 38, NORMAL: 31, LOW: 25 };
/** 에브리타임에서 불러온 매주 수업 (#209). weekday 0=일요일, 자정부터 분 */
type ClassSlot = { slot_id: string; name: string; place: string | null; weekday: number; start_minute: number; end_minute: number };
type TimetableSource = { provider: "EVERYTIME"; url: string; label: string | null; imported_at: string };
/** 수업 요일(0=일) → 시간표 열(0=월) */
const classCol = (weekday: number) => (weekday + 6) % 7;
/** 그 칸(30분)이 수업과 겹치는가 */
const cellInClass = (classes: ClassSlot[], d: number, h: number) =>
  classes.some((c) => classCol(c.weekday) === d && c.start_minute < (h + 1) * SLOT_MIN && h * SLOT_MIN < c.end_minute);

// 구현 가정: 시간표가 비어 있으면 매일 19~22시를 기본값으로 보여줌
const defaultWeek = (): Week => DAYS.map(() => Array.from({ length: SLOTS }, (_, i) => i >= 38 && i < 44));
/** KST 날짜 키 → 월=0 … 일=6 */
const weekdayOf = (key: string) => (new Date(`${key}T00:00:00Z`).getUTCDay() + 6) % 7;
const nextKey = (key: string) => new Date(Date.parse(`${key}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/** 예전에 날짜 구간으로 저장한 가용시간 → 요일별 시간표 (앞으로의 구간만 봄). 다음에 저장하면 요일 패턴으로 바뀜 (#263) */
function weekFromWindows(windows: { start: string; end: string }[]): Week | null {
  const week = emptyWeek();
  let any = false;
  for (const w of windows) {
    if (new Date(w.end).getTime() <= Date.now()) continue;
    const key = kstDateKey(w.start);
    const d = weekdayOf(key);
    const sh = toSlot(formatTime(w.start));
    const endKey = kstDateKey(w.end);
    const eh = endKey > key ? SLOTS : toSlot(formatTime(w.end), true);
    for (let h = sh; h < eh; h++) week[d]![h] = true;
    any = true;
  }
  return any ? week : null;
}

/**
 * 한 주 시간표 → 실제 날짜 구간 (오늘부터 마지막 시험 전날까지). 화면의 합계에만 씀 — 저장은 요일 패턴으로 (#263)
 * 구현 가정: 시간표는 매주 반복, 마지막 시험일 당일은 넣지 않음, 과목이 없으면 2주
 */
function windowsFromWeek(week: Week, lastExam: string | null): { start: string; end: string }[] {
  const todayKey = kstDateKey(new Date().toISOString());
  const until = lastExam ?? kstDatePlus(14);
  const n = Math.max(0, daysBetween(todayKey, until));
  const out: { start: string; end: string }[] = [];
  let key = todayKey;
  for (let i = 0; i < n; i++, key = nextKey(key)) {
    for (const [a, b] of runsOf(week[weekdayOf(key)]!)) {
      const end = b === SLOTS ? kstToIso(nextKey(key), "00:00") : kstToIso(key, slotTime(b));
      if (new Date(end).getTime() <= Date.now()) continue;
      out.push({ start: kstToIso(key, slotTime(a)), end });
    }
  }
  return out;
}

export default function PlanBuilder({ prompts, syllabusLimits, ai, canReset }: { canReset: boolean; prompts: Record<ExternalOutputKind, string>; syllabusLimits: SyllabusLimits; ai: "gemini" | "mock" }) {
  const { color: courseColor, refresh: refreshColors } = useCourseColors();
  // 서버가 받는 시험일 범위를 입력란에도 (#233)
  const { min: examMin, max: examMax } = examDateRange();
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [courses, setCourses] = useState<Course[]>([]);
  const [selected, setSelected] = useState<string>("");
  const [form, setForm] = useState<{ name: string; exam_date: string; priority_level: PriorityLevel }>({
    name: "",
    exam_date: kstDatePlus(14),
    priority_level: "NORMAL",
  });
  const [kind, setKind] = useState<ExternalOutputKind>("SYLLABUS");
  const [texts, setTexts] = useState<Partial<Record<ExternalOutputKind, string>>>({});
  const [results, setResults] = useState<Record<string, SourceResult[]>>({});
  const [week, setWeek] = useState<Week>(defaultWeek);
  /** 서버에 저장된 요일 패턴 (#272). undefined = 불러오는 중, null = 저장된 패턴 없음(기본값을 보여 주는 중)·불러오기 실패 */
  const [savedWeek, setSavedWeek] = useState<Week | null | undefined>(undefined);
  const [classes, setClasses] = useState<ClassSlot[]>([]);
  const [timetable, setTimetable] = useState<TimetableSource | null>(null);
  const [etUrl, setEtUrl] = useState("");
  const [schedule, setSchedule] = useState<ScheduleView | null>(null);
  /** 지금 계획을 만들 수 있는 과목 / 학습범위가 없는 과목 (#214) */
  const [targets, setTargets] = useState<PlanTargets>({ ready: [], needs_scope: [] });
  const [busy, setBusy] = useState(false);
  /** 1단계에서 고치는 중인 과목 (#225) */
  const [editing, setEditing] = useState<{ course_id: string; name: string; exam_date: string; times: ExamTimes } | null>(null);
  /** 과목별 시험 시작·종료 시각 (#146, 선택 입력) */
  const [examTimes, setExamTimes] = useState<Record<string, ExamTimes>>({});
  /** 새 과목의 시험 시각 */
  const [newTimes, setNewTimes] = useState<ExamTimes>(NO_TIMES);
  const [message, setMessage] = useState<{ type: "ok" | "error"; text: string } | null>(null);

  useEffect(() => {
    api<{ courses: Course[]; exam_start_at: Record<string, string>; exam_end_at: Record<string, string> }>("/api/courses")
      .then((r) => {
        setCourses(r.courses);
        setExamTimes(Object.fromEntries(r.courses.map((c) => [c.course_id, toExamTimes(r.exam_start_at[c.course_id], r.exam_end_at[c.course_id])])));
        if (r.courses[0]) setSelected((s) => s || r.courses[0]!.course_id);
      })
      .catch((e) => setMessage({ type: "error", text: errorText(e) }));
    api<{ windows: { start: string; end: string }[]; weekly: WeeklySlot[] }>("/api/availability")
      .then((r) => {
        const saved = weekFromWeekly(r.weekly);
        const w = saved ?? weekFromWindows(r.windows);
        if (w) setWeek(w);
        // 예전 날짜 구간만 있으면 요일 패턴으로 다시 저장해야 하므로 '저장된 패턴 없음'으로 둠
        setSavedWeek(saved);
      })
      .catch((e) => {
        setSavedWeek(null);
        setMessage({ type: "error", text: errorText(e) });
      });
    api<{ source: TimetableSource | null; slots: ClassSlot[] }>("/api/timetable")
      .then((r) => {
        setClasses(r.slots);
        setTimetable(r.source);
        if (r.source) setEtUrl(r.source.url);
      })
      .catch(() => undefined);
  }, []);

  // #229: 2단계를 다시 열면(새로고침 등) 저장된 학습범위를 불러와 보고 고칠 수 있게
  useEffect(() => {
    if (step !== 2 || !selected || results[selected]) return;
    let gone = false;
    api<CourseScope>(`/api/courses/${selected}/scope`)
      .then((scope) => {
        if (gone) return;
        const saved: SourceResult[] = [];
        if (scope.chapters.length) saved.push({ kind: "SYLLABUS", chapters: scope.chapters, units: scope.units, warnings: [] });
        if (scope.problemSets.length) saved.push({ kind: "RECALL_PROBLEM_LIST", problemSets: scope.problemSets, questions: scope.questions, warnings: [] });
        setResults((all) => (all[selected] ? all : { ...all, [selected]: saved }));
      })
      .catch(() => undefined);
    return () => {
      gone = true;
    };
  }, [step, selected, results]);

  useEffect(() => {
    if (step !== 3) return;
    Promise.all([api<{ schedule: ScheduleView }>("/api/schedule"), api<PlanTargets>("/api/plan")])
      .then(([r, t]) => {
        setTargets(t);
        setSchedule(r.schedule);
      })
      .catch((e) => setMessage({ type: "error", text: errorText(e) }));
  }, [step]);

  async function run(fn: () => Promise<string | void>) {
    setBusy(true);
    setMessage(null);
    try {
      const text = await fn();
      if (text) setMessage({ type: "ok", text });
    } catch (e) {
      setMessage({ type: "error", text: errorText(e) });
    } finally {
      setBusy(false);
    }
  }

  const lastExam = courses.length ? courses.map((c) => c.exam_date).sort().at(-1)! : null;
  // 합계는 '한 주'·'시험까지' 모두 수업 칸을 뺀 기준 (저장하는 공부 가능 시간은 그대로 — 수업은 계획 때 바쁜 시간으로 빠짐)
  const freeWeek = useMemo(() => week.map((day, d) => day.map((on, h) => on && !cellInClass(classes, d, h))), [week, classes]);
  const freeWindows = useMemo(() => windowsFromWeek(freeWeek, lastExam), [freeWeek, lastExam]);

  const addCourse = () =>
    run(async () => {
      const problem = examTimeProblem(newTimes);
      if (problem) throw new Error(problem);
      const { course, replanned } = await api<{ course: Course; replanned: boolean }>("/api/courses", { method: "POST", body: { ...form, ...examTimeBody(form.exam_date, newTimes) } });
      setCourses((cs) => [...cs, course]);
      setExamTimes((t) => ({ ...t, [course.course_id]: newTimes }));
      setNewTimes(NO_TIMES);
      setSelected(course.course_id);
      setForm((f) => ({ ...f, name: "" }));
      refreshColors();
      return `과목 "${course.name}"을 등록했어요${replanned ? ". 바뀐 시험·수업 시간에 맞춰 계획도 다시 짰어요" : ""}`;
    });

  const setPriority = (c: Course, priority_level: PriorityLevel) =>
    run(async () => {
      const r = await api<{ course: Course }>(`/api/courses/${c.course_id}`, { method: "PATCH", body: { priority_level } });
      setCourses((cs) => cs.map((x) => (x.course_id === c.course_id ? r.course : x)));
    });

  /** 과목명·시험일 고치기 (#225). 바뀐 값만 보냄 — 시험일이 바뀌고 계획이 있으면 서버가 재계획 */
  const saveCourse = (c: Course) =>
    run(async () => {
      if (!editing) return;
      const before = examTimes[c.course_id] ?? NO_TIMES;
      const timesChanged = editing.times.start !== before.start || editing.times.end !== before.end;
      // 바뀌었을 때만 확인 — 종료 시각만 저장된 과목(#224 API)도 이름은 고칠 수 있게
      const problem = timesChanged ? examTimeProblem(editing.times) : null;
      if (problem) throw new Error(problem);
      const dateChanged = editing.exam_date !== c.exam_date;
      const body: { name?: string; exam_date?: string; exam_start_at?: string | null; exam_end_at?: string | null } = {};
      if (editing.name.trim() !== c.name) body.name = editing.name.trim();
      if (dateChanged) body.exam_date = editing.exam_date;
      // 시각이 바뀌었거나, 시험일이 바뀌어 저장된 시각도 새 날짜로 옮겨야 할 때만 보냄 (시험일만 보내면 날짜가 어긋나 400)
      if (timesChanged || (dateChanged && before.end)) Object.assign(body, examTimeBody(editing.exam_date, editing.times));
      if (!Object.keys(body).length) {
        setEditing(null);
        return;
      }
      const r = await api<{ course: Course; replanned: boolean; exam_start_at: string | null; exam_end_at: string | null }>(`/api/courses/${c.course_id}`, { method: "PATCH", body });
      setCourses((cs) => cs.map((x) => (x.course_id === c.course_id ? r.course : x)));
      setExamTimes((t) => ({ ...t, [c.course_id]: toExamTimes(r.exam_start_at, r.exam_end_at) }));
      refreshColors();
      setEditing(null);
      return `과목을 "${r.course.name}" · ${r.course.exam_date.slice(5).replace("-", "월 ")}일 시험으로 고쳤어요${r.replanned ? ". 바뀐 내용에 맞춰 계획도 다시 짰어요" : ""}`;
    });

  /** 과목 지우기 (#225). 계획(블록)·실행 기록이 있으면 서버가 409로 막음 — 그 이유를 그대로 보여 줌 */
  const removeCourse = (c: Course) => {
    if (!confirm(`"${c.name}" 과목을 지울까요? 올린 학습 범위(실라버스·문제 리스트 해석 결과)도 함께 지워져요.`)) return;
    void run(async () => {
      let replanned = false;
      try {
        // #224·#264: 종료 시각이 있거나 에브리타임 수업과 이어진 과목을 지우면 다른 과목이 재계획될 수 있음 — 안내에 표시
        replanned = (await api<{ replanned?: boolean }>(`/api/courses/${c.course_id}`, { method: "DELETE" })).replanned === true;
      } catch (e) {
        if (e instanceof ApiError && (e.code === "COURSE_HAS_BLOCKS" || e.code === "COURSE_HAS_RECORDS")) {
          throw new Error(e.code === "COURSE_HAS_RECORDS"
            ? `"${c.name}"은 이미 공부한 기록(타이머·수행률)이 있어 지울 수 없어요`
            : `"${c.name}"은 이미 계획이 있는 과목이라 지울 수 없어요`);
        }
        throw e;
      }
      const rest = courses.filter((x) => x.course_id !== c.course_id);
      setCourses(rest);
      setResults(({ [c.course_id]: _, ...others }) => others);
      setSelected((s) => (s === c.course_id ? rest[0]?.course_id ?? "" : s));
      if (editing?.course_id === c.course_id) setEditing(null);
      setExamTimes(({ [c.course_id]: _, ...others }) => others);
      refreshColors();
      return `과목 "${c.name}"을 지웠어요${replanned ? ". 바뀐 시험·수업 시간에 맞춰 계획도 다시 짰어요" : ""}`;
    });
  };

  const importTimetable = () =>
    run(async () => {
      const r = await api<{ source: TimetableSource; slots: ClassSlot[] }>("/api/timetable/everytime", { method: "POST", body: { url: etUrl } });
      setClasses(r.slots);
      setTimetable(r.source);
      return `수업 ${new Set(r.slots.map((c) => c.name)).size}과목 · 주 ${r.slots.length}회를 불러왔어요. 수업 시간에는 공부를 놓지 않아요`;
    });

  const clearTimetable = () =>
    run(async () => {
      await api("/api/timetable", { method: "DELETE" });
      setClasses([]);
      setTimetable(null);
      return "시간표 연결을 해제했어요";
    });

  /**
   * 단계 이동 (#272). 1단계를 떠날 때는 '다음' 버튼이든 단계 탭이든 바뀐 시간표를 먼저 저장 — 저장에 실패하면 이동하지 않고 안내
   * 요일 패턴으로 저장 — 과목 추가·시험일 변경 뒤에도 서버가 새 시험일까지 펼침 (#263)
   */
  const goStep = (n: 1 | 2 | 3) => {
    if (n === step) return;
    if (step !== 1 || !weekNeedsSave(week, savedWeek)) {
      setStep(n);
      return;
    }
    const sent = week;
    void run(async () => {
      try {
        await api("/api/availability", { method: "PUT", body: { weekly: weeklyFromWeek(sent) } });
      } catch (e) {
        throw new Error(`한 주 시간표를 저장하지 못해 1단계에 머물러요. 다시 눌러 주세요 (${errorText(e)})`);
      }
      setSavedWeek(sent);
      setStep(n);
    });
  };

  const submitSource = () =>
    run(async () => {
      const r = await api<SourceResult>(`/api/courses/${selected}/sources`, { method: "POST", body: { kind, text: texts[kind] ?? "" } });
      setResults((all) => ({ ...all, [selected]: [...(all[selected] ?? []).filter((x) => x.kind !== r.kind), r] }));
      setTexts((t) => ({ ...t, [kind]: "" }));
      return "읽어서 학습 범위에 연결했어요";
    });

  /** 고친 뒤 서버가 돌려준 학습범위로 화면의 해석 결과를 바꿈 (경고는 그대로) */
  const applyScope = (courseId: string, scope: CourseScope) =>
    setResults((all) => ({
      ...all,
      [courseId]: (all[courseId] ?? []).map((r) =>
        r.chapters ? { ...r, chapters: scope.chapters, units: scope.units } : r.problemSets ? { ...r, problemSets: scope.problemSets, questions: scope.questions } : r,
      ),
    }));

  const scopePath = (kind: "CHAPTER" | "UNIT", id: string) => `/api/courses/${selected}/${kind === "CHAPTER" ? "chapters" : "units"}/${id}`;

  /** 대단원·중단원 이름 바꾸기 (#229). 성공하면 true (입력란을 닫음) */
  const renameScope = async (kind: "CHAPTER" | "UNIT", id: string, name: string) => {
    let ok = false;
    const courseId = selected;
    await run(async () => {
      applyScope(courseId, await api<CourseScope>(scopePath(kind, id), { method: "PATCH", body: { name } }));
      ok = true;
      return `${kind === "CHAPTER" ? "대단원" : "중단원"} 이름을 "${name}"(으)로 바꿨어요`;
    });
    return ok;
  };

  /** 대단원·중단원 지우기 (#229). 대단원이면 그 안의 중단원도 함께. 계획이 있는 과목이면 409 안내 */
  const deleteScope = (kind: "CHAPTER" | "UNIT", id: string, name: string) => {
    const shown = results[selected] ?? [];
    const unitIds = new Set(kind === "CHAPTER" ? shown.flatMap((r) => r.units ?? []).filter((u) => u.chapter_id === id).map((u) => u.unit_id) : [id]);
    // 지운 단원에만 연결된 문항은 함께 지워짐 — 되돌릴 수 없으니 확인 창에서 미리 알림 (#245 리뷰)
    const goneQuestions = shown.flatMap((r) => r.questions ?? []).filter((q) => q.unit_ids.every((u) => unitIds.has(u))).length;
    const what = kind === "CHAPTER" ? `대단원 "${name}"과 그 안의 중단원 ${unitIds.size}개를` : `중단원 "${name}"을`;
    const also = goneQuestions ? ` 그 단원에만 연결된 문항 ${goneQuestions}개도 함께 지워져요.` : "";
    if (!confirm(`${what} 학습범위에서 지울까요? 지우면 계획에 들어가지 않아요.${also}`)) return;
    const courseId = selected;
    void run(async () => {
      try {
        const r = await api<CourseScope & { removed: { questions: number } }>(scopePath(kind, id), { method: "DELETE" });
        applyScope(courseId, r);
        return `"${name}"을 학습범위에서 지웠어요${r.removed.questions ? ` (그 단원에만 연결된 문항 ${r.removed.questions}개도 함께)` : ""}`;
      } catch (e) {
        if (e instanceof ApiError && (e.code === "COURSE_HAS_BLOCKS" || e.code === "COURSE_HAS_RECORDS")) {
          throw new Error("이미 계획이 있는 과목은 단원을 지울 수 없어요. 이름은 바꿀 수 있어요");
        }
        throw e;
      }
    });
  };

  const createPlan = () =>
    run(async () => {
      // 학습범위가 있고 과업이 없는 과목만 (#214) — 범위 없는 과목이 섞여 있어도 나머지는 만들 수 있게
      const made = targets.ready.map((c) => c.name);
      let next: ScheduleView;
      try {
        await api("/api/plan", { method: "POST", body: { course_ids: targets.ready.map((c) => c.course_id) } });
        next = (await api<{ schedule: ScheduleView }>("/api/schedule")).schedule;
        setSchedule(next);
      } finally {
        // 실패해도(다른 탭에서 먼저 만든 경우 등) 만들 수 있는 과목을 다시 읽어 같은 409가 반복되지 않게
        await api<PlanTargets>("/api/plan").then(setTargets).catch(() => undefined);
      }
      // #272: 하나도 놓지 못했으면 성공 안내를 띄우지 않음 (화면 본문이 1단계 시간표를 확인하라고 안내)
      if (allHeld(next.blocks.length, next.holds.length)) return;
      return `${made.join(", ")} 계획을 만들었어요`;
    });

  const resetDemo = () => {
    if (!confirm("지금 사용자의 과목·계획·기록을 모두 지웁니다. 계속할까요?")) return;
    void run(async () => {
      await api("/api/demo/reset", { method: "POST" });
      setCourses([]);
      setSelected("");
      setResults({});
      setWeek(defaultWeek());
      setSavedWeek(null);
      setClasses([]);
      setTimetable(null);
      setEtUrl("");
      setSchedule(null);
      setStep(1);
      refreshColors();
      return "데모 데이터를 초기화했어요";
    });
  };

  /** 외부 AI 프롬프트 복사 → 결과 붙여넣기 → 해석 (짭라버스, 그리고 #228 뒤로는 문제 목록의 고급 옵션) */
  const pastePanel = (
    <>
      <p className="step-line">① 이 프롬프트를 복사해, {KINDS.find((k) => k.kind === kind)!.hint}</p>
      <div className="prompt-box">
        <pre>{prompts[kind]}</pre>
        <button className="sm copy" onClick={() => void navigator.clipboard?.writeText(prompts[kind]).then(() => setMessage({ type: "ok", text: "프롬프트를 복사했어요" }))}>복사</button>
      </div>
      <p className="step-line">② 받은 결과를 그대로 붙여 넣어 주세요</p>
      <textarea className="paste-box" value={texts[kind] ?? ""} onChange={(e) => setTexts({ ...texts, [kind]: e.target.value })} placeholder="외부 AI 결과 텍스트" />
      <div className="row" style={{ marginTop: 12, gap: 14 }}>
        <button className="primary" disabled={busy || !selected || !(texts[kind] ?? "").trim()} onClick={submitSource}>해석하기</button>
        <span className="label">서비스 AI가 읽고, 저장 전에 형식을 확인해요</span>
      </div>
    </>
  );

  return (
    <div className="page">
      <div className="steps">
        {(["과목 · 시간", "학습 범위", "계획 확인"] as const).map((s, i) => {
          const n = (i + 1) as 1 | 2 | 3;
          return (
            <button key={s} className={`step-tab${n === step ? " on" : ""}`} onClick={() => goStep(n)} disabled={busy || (n > 1 && courses.length === 0)}>
              <Stone seed={`step-${n}`} size={14} fill={n < step ? 1 : 0} focus={n === step} />
              {n}  {s}
            </button>
          );
        })}
        <span className="tabs-gap" />
        {canReset && <button className="ghost small" disabled={busy} onClick={resetDemo}>데모 초기화</button>}
      </div>
      {message && <p className={`notice ${message.type === "ok" ? "ok" : "error"}`}>{message.text}</p>}

      {step === 1 && (
        <div className="two-col">
          <section>
            <span className="label">과목</span>
            <h1 className="hero-title">어떤 시험을 준비하나요?</h1>
            <ul className="course-list">
              {courses.map((c) => (
                <li key={c.course_id}>
                  <Stone seed={c.course_id} size={PRIORITY_SIZE[c.priority_level]} fill={1} color={courseColor(c.course_id)} />
                  {editing?.course_id === c.course_id ? (
                    <form
                      className="course-edit"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void saveCourse(c);
                      }}
                      onKeyDown={(e) => e.key === "Escape" && setEditing(null)}
                    >
                      <input required autoFocus aria-label="과목명" value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
                      <input required type="date" min={examMin} max={examMax} aria-label="시험일" value={editing.exam_date} onChange={(e) => setEditing({ ...editing, exam_date: e.target.value })} />
                      <ExamTimeInputs value={editing.times} onChange={(times) => setEditing({ ...editing, times })} />
                      <span className="row" style={{ gap: 8 }}>
                        <button type="submit" className="sm" disabled={busy || !editing.name.trim() || !editing.exam_date}>저장</button>
                        <button type="button" className="ghost small" disabled={busy} onClick={() => setEditing(null)}>취소</button>
                      </span>
                    </form>
                  ) : (
                    <div className="course-info">
                      <strong>{c.name}</strong>
                      <span className="label">{c.exam_date.slice(5).replace("-", "월 ")}일{examTimes[c.course_id]?.end && <span className="num"> {formatExamTimes(examTimes[c.course_id])}</span>} 시험 · {formatDday(kstDatePlus(0), c.exam_date)}</span>
                      <span className="course-actions">
                        <button type="button" className="link-btn" disabled={busy} onClick={() => setEditing({ course_id: c.course_id, name: c.name, exam_date: c.exam_date, times: examTimes[c.course_id] ?? NO_TIMES })}>수정</button>
                        <button type="button" className="link-btn danger" disabled={busy} onClick={() => removeCourse(c)}>삭제</button>
                      </span>
                    </div>
                  )}
                  <div className="prio">
                    {(["HIGH", "NORMAL", "LOW"] as const).map((p) => (
                      <button key={p} className={`prio-btn${c.priority_level === p ? " on" : ""}`} disabled={busy} onClick={() => c.priority_level !== p && setPriority(c, p)}>
                        {PRIORITY_LABEL[p]}
                      </button>
                    ))}
                  </div>
                </li>
              ))}
              <li className="add-row">
                <span className="add-circle">+</span>
                <form
                  className="add-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void addCourse();
                  }}
                >
                  <input required placeholder="과목 추가 (예: 금융공학)" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
                  <input required type="date" min={examMin} max={examMax} aria-label="시험일" value={form.exam_date} onChange={(e) => setForm({ ...form, exam_date: e.target.value })} />
                  <ExamTimeInputs value={newTimes} onChange={setNewTimes} />
                  <select aria-label="중요도" value={form.priority_level} onChange={(e) => setForm({ ...form, priority_level: e.target.value as PriorityLevel })}>
                    {(["HIGH", "NORMAL", "LOW"] as const).map((p) => <option key={p} value={p}>{PRIORITY_LABEL[p]}</option>)}
                  </select>
                  <button type="submit" className="sm" disabled={busy || !form.name.trim()}>추가</button>
                </form>
              </li>
            </ul>
            <p className="label" style={{ marginTop: 20 }}>과목은 돌의 색, 중요도는 돌의 크기로 보여요. 과목명 · 시험일 · 중요도만 직접 적어요. 시험 시각은 선택이고, 적으면 시험이 끝날 때까지 그날은 다른 과목도 비워 둬요.</p>
          </section>

          <section>
            <span className="label">공부할 수 있는 시간</span>
            <div className="row spread" style={{ alignItems: "baseline" }}>
              <h2 className="sub-title">한 주 시간표</h2>
              <span className="label num">월요일 0시 – 일요일 24시</span>
            </div>
            <WeekGrid week={week} classes={classes} onChange={setWeek} />
            <div className="row spread" style={{ marginTop: 14 }}>
              <span className="label">칸을 누르거나 끌어서 칠하세요. 이 한 주가 시험일까지 반복돼요.</span>
              <span className="row" style={{ gap: 18 }}>
                <span className="legend-item"><i className="legend-bar" />공부</span>
                <span className="legend-item"><i className="legend-class" />수업</span>
              </span>
            </div>
            <TimetableImport
              url={etUrl}
              onUrl={setEtUrl}
              source={timetable}
              classes={classes}
              busy={busy}
              onImport={importTimetable}
              onClear={clearTimetable}
            />
            <CalendarPanel returnTo="/plan/new" />
            <div className="hair-line" />
            <div className="stats-row">
              <div><span className="label">한 주</span><strong className="num">{formatMinutes(freeWeek.flat().filter(Boolean).length * SLOT_MIN)}</strong></div>
              <div>
                <span className="label">{lastExam ? `${formatDayKey(lastExam)} 시험까지` : "앞으로 2주"}</span>
                <strong className="num">{formatMinutes(freeWindows.reduce((s, w) => s + minutesBetween(w.start, w.end), 0))}</strong>
              </div>
            </div>
            <div className="row" style={{ justifyContent: "flex-end", marginTop: 16 }}>
              <button className="primary" disabled={busy || courses.length === 0} onClick={() => goStep(2)}>다음 · 학습 범위</button>
            </div>
          </section>
        </div>
      )}

      {step === 2 && (
        <div className="two-col">
          <section>
            <span className="label">{kind === "SYLLABUS" ? "강의계획서 올리기" : kind === "RECALL_PROBLEM_LIST" ? "기출 자료" : "외부 AI에게 맡기기"}</span>
            <div className="course-tabs">
              {courses.map((c) => (
                <button key={c.course_id} className={`course-tab${c.course_id === selected ? " on" : ""}`} onClick={() => setSelected(c.course_id)}>
                  <span className="dot" style={{ background: courseColor(c.course_id) }} />
                  {c.name}
                </button>
              ))}
            </div>
            <div className="kind-tabs">
              {KINDS.map((k) => (
                <button key={k.kind} className={`kind-tab${k.kind === kind ? " on" : ""}`} onClick={() => setKind(k.kind)}>{k.title}</button>
              ))}
              <span className="label" style={{ marginLeft: "auto" }}>실라버스가 없으면 짭라버스</span>
            </div>
            {kind === "SYLLABUS" ? (
              // 실라버스: 강의계획서 파일을 서비스 AI가 직접 읽음 (#169) — 외부 AI 프롬프트는 이 탭에서 뺌
              <SyllabusUpload<SourceResult>
                key={selected}
                courseId={selected}
                limits={syllabusLimits}
                ai={ai}
                scopeHint={(results[selected] ?? []).some((r) => r.kind === "SYLLABUS" && r.warnings.some(isScopeWarning))}
                onResult={(r) => {
                  setResults((all) => ({ ...all, [selected]: [...(all[selected] ?? []).filter((x) => x.kind !== r.kind), r] }));
                  setMessage({ type: "ok", text: "강의계획서를 읽어서 학습 범위에 연결했어요" });
                }}
                onError={(text) => setMessage({ type: "error", text })}
              />
            ) : (
              <>
                {kind === "RECALL_PROBLEM_LIST" ? (
                  <>
                    <ExamNames key={selected} courseId={selected} onMessage={setMessage} />
                    {/* #228: 문항별 단원 연결(외부 AI 결과 붙여넣기)은 고급 옵션으로 남김 — 연결한 문항은 단원 연습문제로 1차 복습 지침에 들어감 */}
                    <details className="legacy-paste">
                      <summary>외부 AI 문제 목록 붙여넣기 (문항마다 단원 연결 · 단원 연습문제용)</summary>
                      {pastePanel}
                    </details>
                  </>
                ) : (
                  pastePanel
                )}
              </>
            )}
          </section>

          <section>
            <span className="label">해석 결과</span>
            {(results[selected] ?? []).length === 0 && <p className="muted" style={{ marginTop: 14 }}>아직 해석한 결과가 없어요. 왼쪽에서 자료를 넣고 해석하세요.</p>}
            {(results[selected] ?? []).some((r) => r.chapters?.length) && <p className="label" style={{ marginTop: 10 }}>이름을 더블클릭하면 고칠 수 있고, ×로 지울 수 있어요.</p>}
            {(results[selected] ?? []).map((r) => (
              <div key={r.kind} className="result">
                {r.chapters?.map((ch, i) => (
                  <div key={ch.chapter_id} className="chapter">
                    <div className="row spread">
                      <span className="row" style={{ gap: 0 }}>
                        <span className="muted num" style={{ marginRight: 12 }}>{i + 1}</span>
                        <ScopeName
                          strong
                          kind="대단원"
                          name={ch.name}
                          busy={busy}
                          onRename={(name) => renameScope("CHAPTER", ch.chapter_id, name)}
                          onDelete={() => deleteScope("CHAPTER", ch.chapter_id, ch.name)}
                        />
                      </span>
                    </div>
                    <div className="units">
                      {r.units?.filter((u) => u.chapter_id === ch.chapter_id).map((u) => (
                        <span key={u.unit_id} className="unit">
                          <Stone seed={u.unit_id} size={11} fill={0} color={courseColor(selected)} />
                          <ScopeName kind="중단원" name={u.name} busy={busy} onRename={(name) => renameScope("UNIT", u.unit_id, name)} onDelete={() => deleteScope("UNIT", u.unit_id, u.name)} />
                        </span>
                      ))}
                    </div>
                  </div>
                ))}
                {r.problemSets?.map((ps) => (
                  <div key={ps.problem_set_id} className="chapter">
                    <strong>{ps.label}</strong> <span className="muted small">{ps.question_range_raw}</span>
                    <div className="units">{r.questions?.filter((q) => q.problem_set_id === ps.problem_set_id).map((q) => <span key={q.question_id} className="unit">{q.label}{/^\d+(\([a-z0-9]+\)|[a-z])?$|\s\d+$/i.test(q.label) ? "번" : ""}</span>)}</div>
                  </div>
                ))}
                {r.warnings.map((w) => <p key={w} className="warn-text small"><i className="storm-dot" />{w}</p>)}
              </div>
            ))}
            <div className="row" style={{ justifyContent: "flex-end", marginTop: 20 }}>
              <button className="primary" onClick={() => goStep(3)}>다음 · 계획 확인</button>
            </div>
          </section>
        </div>
      )}

      {step === 3 && <PlanResult schedule={schedule} targets={targets} courses={courses} busy={busy} ai={ai} onCreate={createPlan} onFixWeek={() => goStep(1)} />}
    </div>
  );
}

/** 시험 시작–끝 시각 (#146, 선택). 둘 다 비우거나 둘 다 적음 */
function ExamTimeInputs({ value, onChange }: { value: ExamTimes; onChange: (t: ExamTimes) => void }) {
  return (
    <span className="exam-times" title="시험 시각 (선택)">
      <label>
        <span className="label">시험 시작</span>
        <input type="time" aria-label="시험 시작 시각 (선택)" value={value.start} onChange={(e) => onChange({ ...value, start: e.target.value })} />
      </label>
      <label>
        <span className="label">끝</span>
        <input type="time" aria-label="시험 끝나는 시각 (선택)" required={!!value.start} value={value.end} onChange={(e) => onChange({ ...value, end: e.target.value })} />
      </label>
    </span>
  );
}

/* 한 주 시간표 (시안 01): 열 = 요일, 세로 = 0~24시를 30분 칸으로. 칸을 누르거나 끌어서 칠함 */
function WeekGrid({ week, classes, onChange }: { week: Week; classes: ClassSlot[]; onChange: (w: Week) => void }) {
  const [paint, setPaint] = useState<boolean | null>(null);
  useEffect(() => {
    const stop = () => setPaint(null);
    window.addEventListener("pointerup", stop);
    return () => window.removeEventListener("pointerup", stop);
  }, []);
  const setCell = (d: number, h: number, v: boolean) => {
    // 수업 칸(#209)은 고정 일정이라 새로 칠하지 않음 (예전에 칠한 칸을 지우는 것은 됨)
    if (week[d]![h] === v || (v && cellInClass(classes, d, h))) return;
    onChange(week.map((day, i) => (i === d ? day.map((x, j) => (j === h ? v : x)) : day)));
  };
  const down = (d: number, h: number) => (e: PointerEvent) => {
    e.preventDefault();
    if (cellInClass(classes, d, h) && !week[d]![h]) return;
    (e.target as HTMLElement).releasePointerCapture?.(e.pointerId);
    const v = !week[d]![h];
    setPaint(v);
    setCell(d, h, v);
  };
  return (
    <div className="week">
      <div className="week-hours">
        {Array.from({ length: 25 }, (_, h) => h).map((h) => <span key={h} className={`num${h % 6 === 0 ? " major" : ""}`} style={{ top: `${(h / 24) * 100}%` }}>{h}</span>)}
      </div>
      {DAYS.map((name, d) => (
        <div key={name} className="week-col">
          <span className={`week-day${d > 4 ? " weekend" : ""}`}>{name}</span>
          <div className="week-track">
            {Array.from({ length: 23 }, (_, i) => i + 1).map((h) => <i key={h} className={`week-guide${h % 6 === 0 ? " major" : ""}`} style={{ top: `${(h / 24) * 100}%` }} />)}
            {runsOf(week[d]!).map(([a, b]) => (
              <span key={a} className="week-run" style={{ top: `calc(${(a / SLOTS) * 100}% + 1px)`, height: `calc(${((b - a) / SLOTS) * 100}% - 2px)` }} />
            ))}
            {classes.filter((c) => classCol(c.weekday) === d).map((c) => (
              <span
                key={c.slot_id}
                className="week-class"
                title={`${c.name}${c.place ? ` · ${c.place}` : ""} (수업)`}
                style={{ top: `calc(${(c.start_minute / 1440) * 100}% + 1px)`, height: `calc(${((c.end_minute - c.start_minute) / 1440) * 100}% - 2px)` }}
              >
                {c.name}
              </span>
            ))}
            {week[d]!.map((_, h) => (
              <button
                key={h}
                className="week-cell"
                aria-label={`${name}요일 ${slotTime(h)}${cellInClass(classes, d, h) ? " (수업)" : ""}`}
                aria-pressed={week[d]![h]}
                disabled={cellInClass(classes, d, h) && !week[d]![h]}
                onPointerDown={down(d, h)}
                onPointerEnter={() => paint !== null && setCell(d, h, paint)}
              />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/* 에브리타임 시간표 불러오기 (#209): 공개 시간표 URL → 매주 수업을 '수업' 칸으로 고정 */
function TimetableImport({
  url,
  onUrl,
  source,
  classes,
  busy,
  onImport,
  onClear,
}: {
  url: string;
  onUrl: (v: string) => void;
  source: TimetableSource | null;
  classes: ClassSlot[];
  busy: boolean;
  onImport: () => void;
  onClear: () => void;
}) {
  const names = [...new Set(classes.map((c) => c.name))];
  return (
    <div className="timetable">
      <span className="label">에브리타임 시간표</span>
      <form
        className="ask"
        onSubmit={(e) => {
          e.preventDefault();
          onImport();
        }}
      >
        <input value={url} onChange={(e) => onUrl(e.target.value)} placeholder="https://everytime.kr/@…  (시간표 → 공유 → URL 복사)" aria-label="에브리타임 시간표 URL" />
        <button type="submit" className="primary sm" disabled={busy || !url.trim()}>{source ? "다시 불러오기" : "불러오기"}</button>
      </form>
      {source ? (
        <div className="timetable-meta">
          <span className="label">
            {source.label ?? "시간표"} · {names.length}과목 · 주 {classes.length}회 · {formatDayKey(kstDateKey(source.imported_at))} {formatTime(source.imported_at)} 불러옴
          </span>
          <button type="button" className="ghost small" disabled={busy} onClick={onClear}>연결 해제</button>
        </div>
      ) : (
        <p className="label" style={{ marginTop: 8 }}>수업 시간은 고정 일정으로 표시되고, 그 시간에는 공부를 놓지 않아요.</p>
      )}
      {names.length > 0 && (
        <div className="timetable-names">
          {names.map((n) => <span key={n} className="unit"><i className="legend-class sm" />{n}</span>)}
        </div>
      )}
    </div>
  );
}

/* 계획 확인 (시안 03): 날마다 놓인 돌 */
function PlanResult({ schedule, targets, courses, busy, ai, onCreate, onFixWeek }: { schedule: ScheduleView | null; targets: PlanTargets; courses: Course[]; busy: boolean; ai: "gemini" | "mock"; onCreate: () => void; onFixWeek: () => void }) {
  const { color: courseColor, examTime } = useCourseColors();
  if (!schedule) return <p className="muted">불러오는 중…</p>;
  const needsScope = targets.needs_scope.length > 0 && (
    <p className="small muted" style={{ marginTop: 10 }}>{targets.needs_scope.map((c) => c.name).join(", ")}: 학습 범위가 없어 빠져요. 2단계에서 실라버스를 올려 주세요.</p>
  );
  // 배정도 보류도 없고 만들 과목도 없음: 과목이 없거나, 학습 범위가 없거나, 시험이 모두 지났거나, 과업을 모두 마친 경우
  if (schedule.blocks.length === 0 && schedule.holds.length === 0 && targets.ready.length === 0)
    return (
      <div className="empty">
        <strong>지금 새로 만들 계획이 없어요</strong>
        {needsScope || <p>{courses.length === 0 ? "1단계에서 과목을 먼저 추가해 주세요." : "시험일이 오늘이거나 지난 과목이거나, 과업을 모두 마친 상태예요. 새 과목을 추가하거나 시험일을 확인해 주세요."}</p>}
      </div>
    );
  if (schedule.blocks.length === 0 && targets.ready.length > 0)
    return (
      <div className="empty">
        <strong>돌을 만들 준비가 됐어요</strong>
        <p>학습 범위가 있고 아직 계획이 없는 과목으로 블록을 만들고, 한 주 시간표의 빈 시간에 놓아요.</p>
        {ai === "mock" && <p className="small">지금은 서비스 AI 대신 규칙 기반 예시로 만들어요.</p>}
        <button className="primary lg" disabled={busy} onClick={onCreate} style={{ marginTop: 14 }}>계획 만들기</button>
        {needsScope}
      </div>
    );
  const byDay = groupStudyDays(schedule.blocks);
  // 시험일까지 보이도록 과목 시험일도 범위에 넣음
  const keys = [...byDay.keys(), ...courses.map((c) => c.exam_date)].sort();
  if (!keys.length) return <p className="muted">아직 보여 줄 계획이 없어요.</p>;
  const span = Math.min(daysBetween(keys[0]!, keys.at(-1)!), 20);
  const days = Array.from({ length: span + 1 }, (_, i) => new Date(Date.parse(`${keys[0]}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10));
  const tasks = new Map(schedule.blocks.map((b) => [b.task_id, b.task]));
  const count = (a: string) => [...tasks.values()].filter((t) => t.activity === a).length;
  const minutes = schedule.blocks.reduce((s, b) => s + minutesBetween(b.start, b.end), 0);
  // #272: 하나도 놓지 못했으면 성공 문구·'이 계획으로 시작' 대신 시간표를 확인하라고 안내
  const noneFit = allHeld(schedule.blocks.length, schedule.holds.length);
  return (
    <section>
      {(targets.ready.length > 0 || needsScope) && (
        <div className="notice">
          {targets.ready.length > 0 && (
            <div className="row spread">
              <span><strong>{targets.ready.map((c) => c.name).join(", ")}</strong>은 아직 계획이 없어요. 지금 있는 과목의 과업과 기록은 그대로 두고 더해요.</span>
              <button className="primary" disabled={busy} onClick={onCreate}>이 과목 계획 만들기</button>
            </div>
          )}
          {needsScope}
        </div>
      )}
      <div className="row spread" style={{ alignItems: "flex-start" }}>
        {noneFit ? (
          <div>
            <h1 className="hero-title">공부할 시간이 없어 {schedule.holds.length}개를 놓지 못했어요</h1>
            <p className="lead">1단계 한 주 시간표를 확인하세요. 공부할 수 있는 시간을 칠하고 돌아오면, 놓지 못한 과업을 그 시간에 다시 놓아요.</p>
            <div className="row" style={{ gap: 14, marginTop: 14 }}>
              <button className="primary" disabled={busy} onClick={onFixWeek}>1단계 시간표 확인</button>
              <Link href="/tasks" className="warn-text small"><i className="storm-dot" />보류 후보 {schedule.holds.length}개 보기</Link>
            </div>
          </div>
        ) : (
          <div>
            <h1 className="hero-title">돌 {schedule.blocks.length}개를 준비했어요</h1>
            <p className="lead">아직은 모두 빈 돌이에요. 공부한 만큼 빗금으로 채워져요. AI가 블록을 나누고, 스케줄러가 빈 시간에 놓았어요.</p>
          </div>
        )}
        {!noneFit && schedule.holds.length > 0 && (
          <Link href="/tasks" className="warn-text small"><i className="storm-dot" />보류 후보 {schedule.holds.length}개 · 시간 안에 못 넣었어요</Link>
        )}
      </div>
      <div className="columns tall">
        {days.map((d, i) => (
          <div key={d} className="col">
            {courses.filter((c) => c.exam_date === d).map((c) => <span key={c.course_id} className="exam-line"><span className="exam-label" style={examLabelSide(i, days.length) === "right" ? { left: 6, right: "auto" } : undefined}>{c.name} 시험{examTime(c.course_id) && <span className="num"> {examTime(c.course_id)}</span>}</span></span>)}
            <span className="col-stones">
              {(byDay.get(d)?.starts ?? []).map((b) => (
                <Stone key={b.block_id} seed={b.block_id} size={20} minutes={minutesBetween(b.start, b.end)} lie fill={(100 - b.task.remaining_percent) / 100} color={courseColor(b.task.course_id)} />
              ))}
            </span>
            <span className="col-date num">{formatDayKey(d)}</span>
            <span className="col-wd">{formatWeekday(`${d}T12:00:00+09:00`)}</span>
          </div>
        ))}
      </div>
      {!noneFit && (
        <>
          <div className="hair-line" />
          <div className="row spread">
            <div className="stats-row">
              <div><span className="label">학습</span><strong className="num">{count("LEARN")}</strong></div>
              <div><span className="label">인출</span><strong className="num">{count("RECALL")}</strong></div>
              <div><span className="label">복습</span><strong className="num">{count("REVIEW")}</strong></div>
              <div><span className="label">배치</span><strong className="num">{formatMinutes(minutes)}</strong></div>
            </div>
            <Link href="/" className="btn primary lg">이 계획으로 시작</Link>
          </div>
        </>
      )}
    </section>
  );
}
