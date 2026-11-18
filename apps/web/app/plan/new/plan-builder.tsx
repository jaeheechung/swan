"use client";
// S01 계획 만들기 (최소 UI). TODO(프론트 파트): 단계 구성·디자인·입력 보완 UX는 프론트 파트가 확정
import type { ExternalOutputKind } from "@swan/agent";
import type { Chapter, Course, PriorityLevel, ProblemSet, QuestionItem, StudyUnit } from "@swan/contracts";
import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useState } from "react";
import { api, errorText } from "@/lib/client/api";
import { formatTime, kstDateKey, kstDatePlus, kstToIso, PRIORITY_LABEL } from "@/lib/client/format";

const KINDS: { kind: ExternalOutputKind; title: string; hint: string }[] = [
  { kind: "SYLLABUS", title: "실라버스", hint: "실제 실라버스 파일을 외부 AI에 주고 정리받은 텍스트" },
  { kind: "PSEUDO_SYLLABUS", title: "짭라버스 (가상 실라버스)", hint: "실라버스가 없을 때, 교안·학습 자료로 외부 AI가 만든 가상 실라버스" },
  { kind: "RECALL_PROBLEM_LIST", title: "인출연습용 문제 리스트", hint: "가지고 있는 연습문제 자료에서 외부 AI가 추출한 문제 목록 (실라버스를 먼저 제출하세요)" },
];

type SourceResult = {
  kind: ExternalOutputKind;
  chapters?: Chapter[];
  units?: StudyUnit[];
  problemSets?: ProblemSet[];
  questions?: QuestionItem[];
  warnings: string[];
};

interface WindowRow {
  date: string;
  start: string;
  end: string;
}

// 구현 가정: 가용시간 기본값은 오늘부터 7일, 매일 19:00~22:00 (KST)
const defaultWindows = (): WindowRow[] => Array.from({ length: 7 }, (_, i) => ({ date: kstDatePlus(i), start: "19:00", end: "22:00" }));

export default function PlanBuilder({ prompts }: { prompts: Record<ExternalOutputKind, string> }) {
  const router = useRouter();
  const [courses, setCourses] = useState<Course[]>([]);
  const [selected, setSelected] = useState<string>("");
  const [form, setForm] = useState<{ name: string; exam_date: string; priority_level: PriorityLevel }>({
    name: "",
    exam_date: kstDatePlus(14),
    priority_level: "NORMAL",
  });
  const [texts, setTexts] = useState<Partial<Record<ExternalOutputKind, string>>>({});
  const [results, setResults] = useState<Record<string, SourceResult[]>>({});
  const [windows, setWindows] = useState<WindowRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ type: "ok" | "error"; text: string } | null>(null);

  useEffect(() => {
    api<{ courses: Course[] }>("/api/courses")
      .then((r) => {
        setCourses(r.courses);
        if (r.courses[0]) setSelected((s) => s || r.courses[0]!.course_id);
      })
      .catch((e) => setMessage({ type: "error", text: errorText(e) }));
    api<{ windows: { start: string; end: string }[] }>("/api/availability")
      .then((r) => {
        // 이미 지난 구간만 남아 있으면 기본값을 보여줌 (지난 시간은 어차피 배치에 쓰지 않음)
        const upcoming = r.windows.filter((w) => new Date(w.end).getTime() > Date.now());
        setWindows(
          upcoming.length > 0
            ? upcoming.map((w) => ({ date: kstDateKey(w.start), start: formatTime(w.start), end: formatTime(w.end) }))
            : defaultWindows(),
        );
      })
      .catch((e) => setMessage({ type: "error", text: errorText(e) }));
  }, []);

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

  const addCourse = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const { course } = await api<{ course: Course }>("/api/courses", { method: "POST", body: form });
      setCourses((cs) => [...cs, course]);
      setSelected(course.course_id);
      setForm((f) => ({ ...f, name: "" }));
      return `과목 "${course.name}"을 등록했습니다`;
    });
  };

  const submitSource = (kind: ExternalOutputKind) =>
    run(async () => {
      const r = await api<SourceResult>(`/api/courses/${selected}/sources`, { method: "POST", body: { kind, text: texts[kind] ?? "" } });
      setResults((all) => ({ ...all, [selected]: [...(all[selected] ?? []), r] }));
      setTexts((t) => ({ ...t, [kind]: "" }));
      return "텍스트를 해석해 학습범위에 연결했습니다";
    });

  const saveWindows = () =>
    run(async () => {
      const body = { windows: windows.map((w) => ({ start: kstToIso(w.date, w.start), end: kstToIso(w.date, w.end) })) };
      const r = await api<{ schedule: { blocks: unknown[] } }>("/api/availability", { method: "PUT", body });
      return `가용시간 ${windows.length}개 구간을 저장했습니다 (현재 배정 ${r.schedule.blocks.length}개)`;
    });

  const createPlan = () =>
    run(async () => {
      await api("/api/plan", { method: "POST", body: {} });
      router.push("/schedule");
    });

  const resetDemo = () => {
    if (!confirm("데모 사용자의 과목·계획·기록을 모두 지웁니다. 계속할까요?")) return;
    void run(async () => {
      await api("/api/demo/reset", { method: "POST" });
      setCourses([]);
      setSelected("");
      setResults({});
      setWindows(defaultWindows());
      return "데모 데이터를 초기화했습니다";
    });
  };

  const course = courses.find((c) => c.course_id === selected);

  return (
    <section>
      <h1>S01 계획 만들기</h1>
      {message && <p className={message.type === "ok" ? "ok" : "error"}>{message.text}</p>}

      <section className="card">
        <h2>1. 과목 직접 입력 (F01)</h2>
        <form onSubmit={addCourse} className="row">
          <input required placeholder="과목명 (예: 금융공학)" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <label className="row">
            시험일 <input required type="date" value={form.exam_date} onChange={(e) => setForm({ ...form, exam_date: e.target.value })} />
          </label>
          <label className="row">
            중요도
            <select value={form.priority_level} onChange={(e) => setForm({ ...form, priority_level: e.target.value as PriorityLevel })}>
              {(["HIGH", "NORMAL", "LOW"] as const).map((p) => (
                <option key={p} value={p}>{PRIORITY_LABEL[p]}</option>
              ))}
            </select>
          </label>
          <button type="submit" disabled={busy}>과목 추가</button>
        </form>
        {courses.length > 0 && (
          <ul className="plain">
            {courses.map((c) => (
              <li key={c.course_id}>
                <label className="row">
                  <input type="radio" name="course" checked={c.course_id === selected} onChange={() => setSelected(c.course_id)} />
                  <strong>{c.name}</strong>
                  <span className="muted">시험 {c.exam_date} · 중요도 {PRIORITY_LABEL[c.priority_level]}</span>
                </label>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card">
        <h2>2. 외부 AI 아웃풋 붙여넣기 (F02·F03){course ? ` — ${course.name}` : ""}</h2>
        {!course ? (
          <p className="muted">먼저 과목을 추가하거나 선택하세요.</p>
        ) : (
          <>
            <p className="muted">
              아래 프롬프트를 평소 쓰는 AI에 원자료와 함께 넣고, 받은 결과 텍스트를 붙여넣으세요. 실라버스와 짭라버스는 둘 중 하나만 내면 됩니다.
            </p>
            {KINDS.map(({ kind, title, hint }) => (
              <div key={kind}>
                <h3>{title}</h3>
                <p className="muted">{hint}</p>
                <details>
                  <summary>외부 AI용 프롬프트 보기</summary>
                  <pre className="prompt">{prompts[kind]}</pre>
                </details>
                <textarea value={texts[kind] ?? ""} onChange={(e) => setTexts({ ...texts, [kind]: e.target.value })} placeholder="외부 AI 결과 텍스트" />
                <button disabled={busy || !(texts[kind] ?? "").trim()} onClick={() => submitSource(kind)}>제출</button>
              </div>
            ))}
            {(results[selected] ?? []).map((r, i) => (
              <div key={i} className="card">
                <strong>{KINDS.find((k) => k.kind === r.kind)?.title} 해석 결과</strong>
                {r.chapters?.map((ch) => (
                  <div key={ch.chapter_id}>
                    {ch.name}: {r.units?.filter((u) => u.chapter_id === ch.chapter_id).map((u) => u.name).join(", ")}
                  </div>
                ))}
                {r.problemSets?.map((ps) => (
                  <div key={ps.problem_set_id}>
                    {ps.label} ({ps.question_range_raw}): {r.questions?.filter((q) => q.problem_set_id === ps.problem_set_id).map((q) => `${q.label}번`).join(", ")}
                  </div>
                ))}
                {r.warnings.map((w) => (
                  <div key={w} className="warn">⚠ {w}</div>
                ))}
              </div>
            ))}
          </>
        )}
      </section>

      <section className="card">
        <h2>3. 가용시간 (KST)</h2>
        {/* 구현 가정: Google Calendar 연동 대신 날짜별 시간 구간을 직접 입력. TODO(백엔드 파트): 캘린더 연동 */}
        <p className="muted">공부할 수 있는 시간 구간을 날짜별로 입력하세요. 이미 지난 시간은 배치에 쓰지 않습니다.</p>
        <ul className="plain">
          {windows.map((w, i) => (
            <li key={i} className="row">
              <input type="date" value={w.date} onChange={(e) => setWindows(windows.map((x, j) => (j === i ? { ...x, date: e.target.value } : x)))} />
              <input type="time" value={w.start} onChange={(e) => setWindows(windows.map((x, j) => (j === i ? { ...x, start: e.target.value } : x)))} />
              ~
              <input type="time" value={w.end} onChange={(e) => setWindows(windows.map((x, j) => (j === i ? { ...x, end: e.target.value } : x)))} />
              <button onClick={() => setWindows(windows.filter((_, j) => j !== i))}>삭제</button>
            </li>
          ))}
        </ul>
        <div className="row">
          <button
            onClick={() => {
              const last = windows[windows.length - 1];
              setWindows([...windows, { date: last?.date ?? kstDatePlus(0), start: "19:00", end: "22:00" }]);
            }}
          >
            구간 추가
          </button>
          <button disabled={busy} onClick={saveWindows}>가용시간 저장</button>
        </div>
      </section>

      <section className="card">
        <h2>4. 계획 생성 (F04)</h2>
        <p className="muted">학습범위가 있고 아직 계획이 없는 과목 전체로 블록을 만들고 가용시간에 배치합니다. (지금은 가짜 AI의 고정 예시)</p>
        <div className="row">
          <button className="primary" disabled={busy || courses.length === 0} onClick={createPlan}>계획 생성</button>
          <button disabled={busy} onClick={resetDemo}>데모 초기화</button>
        </div>
      </section>
    </section>
  );
}
