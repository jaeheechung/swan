"use client";
// S01 계획 만들기. 디자인: docs/design/stone. TODO(프론트 파트): 단계 구성·입력 보완 UX(과목·시간 화면 시안 01)는 프론트 파트가 확정
import type { ExternalOutputKind } from "@swan/agent";
import type { Chapter, Course, PriorityLevel, ProblemSet, QuestionItem, StudyUnit } from "@swan/contracts";
import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useState } from "react";
import { api, errorText } from "@/lib/client/api";
import { courseColor, formatTime, kstDateKey, kstDatePlus, kstToIso, PRIORITY_LABEL } from "@/lib/client/format";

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
  const hasScope = (results[selected] ?? []).some((r) => (r.units?.length ?? 0) > 0);

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <div className="eyebrow">계획 만들기</div>
          <h1>어떤 시험을 준비하나요?</h1>
          <p className="sub">과목을 등록하고, 외부 AI 결과를 붙여넣고, 공부할 시간을 정하면 블록을 만들어 배치합니다.</p>
        </div>
        <button className="ghost danger" disabled={busy} onClick={resetDemo}>데모 초기화</button>
      </header>
      {message && <p className={`notice ${message.type === "ok" ? "ok" : "error"}`}>{message.text}</p>}

      <section className={`card step${courses.length > 0 ? " is-done" : ""}`}>
        <div className="step-num">1</div>
        <div className="step-body">
          <h2>과목 입력 <span className="muted small">F01</span></h2>
          <form onSubmit={addCourse} className="row">
            <input required placeholder="과목명 (예: 금융공학)" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} style={{ flex: "1 1 180px" }} />
            <label className="inline">
              시험일 <input required type="date" value={form.exam_date} onChange={(e) => setForm({ ...form, exam_date: e.target.value })} />
            </label>
            <label className="inline">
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
            <div style={{ marginTop: 12 }}>
              {courses.map((c) => (
                <label key={c.course_id} className={`course-pick${c.course_id === selected ? " selected" : ""}`}>
                  <input type="radio" name="course" checked={c.course_id === selected} onChange={() => setSelected(c.course_id)} />
                  <span className="dot" style={{ background: courseColor(c.course_id) }} />
                  <strong>{c.name}</strong>
                  <span className="muted small" style={{ marginLeft: "auto" }}>시험 {c.exam_date} · 중요도 {PRIORITY_LABEL[c.priority_level]}</span>
                </label>
              ))}
            </div>
          )}
        </div>
      </section>

      <section className={`card step${hasScope ? " is-done" : ""}`}>
        <div className="step-num">2</div>
        <div className="step-body">
          <h2>
            외부 AI 아웃풋 붙여넣기 <span className="muted small">F02·F03</span>
            {course && <span className="badge" style={{ marginLeft: 8 }}>{course.name}</span>}
          </h2>
          {!course ? (
            <p className="muted">먼저 과목을 추가하거나 선택하세요.</p>
          ) : (
            <>
              <p className="muted small">
                아래 프롬프트를 평소 쓰는 AI에 원자료와 함께 넣고, 받은 결과 텍스트를 붙여넣으세요. 실라버스와 짭라버스는 둘 중 하나만 내면 됩니다.
              </p>
              {KINDS.map(({ kind, title, hint }) => (
                <div key={kind} className="source-box">
                  <h3>{title}</h3>
                  <p className="muted small">{hint}</p>
                  <details>
                    <summary>외부 AI용 프롬프트 보기</summary>
                    <pre className="prompt">{prompts[kind]}</pre>
                  </details>
                  <textarea value={texts[kind] ?? ""} onChange={(e) => setTexts({ ...texts, [kind]: e.target.value })} placeholder="외부 AI 결과 텍스트를 붙여넣으세요" />
                  <div className="row" style={{ justifyContent: "flex-end", marginTop: 8 }}>
                    <button disabled={busy || !(texts[kind] ?? "").trim()} onClick={() => submitSource(kind)}>제출</button>
                  </div>
                </div>
              ))}
              {(results[selected] ?? []).map((r, i) => (
                <div key={i} className="card flat">
                  <strong>{KINDS.find((k) => k.kind === r.kind)?.title} 해석 결과</strong>
                  {r.chapters?.map((ch) => (
                    <div key={ch.chapter_id} className="small">
                      <strong>{ch.name}</strong> — {r.units?.filter((u) => u.chapter_id === ch.chapter_id).map((u) => u.name).join(", ")}
                    </div>
                  ))}
                  {r.problemSets?.map((ps) => (
                    <div key={ps.problem_set_id} className="small">
                      <strong>{ps.label}</strong> ({ps.question_range_raw}) — {r.questions?.filter((q) => q.problem_set_id === ps.problem_set_id).map((q) => `${q.label}번`).join(", ")}
                    </div>
                  ))}
                  {r.warnings.map((w) => (
                    <div key={w} className="small warn">⚠ {w}</div>
                  ))}
                </div>
              ))}
            </>
          )}
        </div>
      </section>

      <section className="card step">
        <div className="step-num">3</div>
        <div className="step-body">
          <h2>가용시간 <span className="muted small">한국 시간</span></h2>
          {/* 구현 가정: Google Calendar 연동 대신 날짜별 시간 구간을 직접 입력. TODO(백엔드 파트): 캘린더 연동 */}
          <p className="muted small">공부할 수 있는 시간 구간을 날짜별로 입력하세요. 이미 지난 시간은 배치에 쓰지 않습니다.</p>
          <div>
            {windows.map((w, i) => (
              <div key={i} className="window-row">
                <input type="date" aria-label="날짜" value={w.date} onChange={(e) => setWindows(windows.map((x, j) => (j === i ? { ...x, date: e.target.value } : x)))} />
                <input type="time" aria-label="시작" value={w.start} onChange={(e) => setWindows(windows.map((x, j) => (j === i ? { ...x, start: e.target.value } : x)))} />
                <span className="muted tilde">~</span>
                <input type="time" aria-label="종료" value={w.end} onChange={(e) => setWindows(windows.map((x, j) => (j === i ? { ...x, end: e.target.value } : x)))} />
                <button className="ghost" aria-label="구간 삭제" onClick={() => setWindows(windows.filter((_, j) => j !== i))}>삭제</button>
              </div>
            ))}
          </div>
          <div className="row" style={{ marginTop: 10 }}>
            <button
              onClick={() => {
                const last = windows[windows.length - 1];
                setWindows([...windows, { date: last?.date ?? kstDatePlus(0), start: "19:00", end: "22:00" }]);
              }}
            >
              + 구간 추가
            </button>
            <button disabled={busy} onClick={saveWindows}>가용시간 저장</button>
          </div>
        </div>
      </section>

      <section className="card step">
        <div className="step-num">4</div>
        <div className="step-body">
          <h2>계획 생성 <span className="muted small">F04</span></h2>
          <p className="muted small">학습범위가 있고 아직 계획이 없는 과목 전체로 블록을 만들고 가용시간에 배치합니다. (지금은 가짜 AI의 고정 예시)</p>
          <button className="primary lg" disabled={busy || courses.length === 0} onClick={createPlan}>계획 생성하고 스케줄 보기 →</button>
        </div>
      </section>
    </div>
  );
}
