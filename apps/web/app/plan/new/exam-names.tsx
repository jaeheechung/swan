"use client";
// 기출 이름 직접 입력 (#228): 과목 추가처럼 기출 이름(+예상 시간)만 적음. 서비스 AI를 부르지 않음.
// 기출문제풀이 과업은 그 과목의 모든 중단원을 한 번씩 학습한 뒤에 놓임 (#108) — 문항별 단원 분석이 필요 없음
import { useEffect, useState } from "react";
import { api, ApiError, errorText } from "@/lib/client/api";

type Exam = { problem_set_id: string; course_id: string; label: string; estimated_minutes: number };

/** 구현 가정: 고를 수 있는 예상 시간 (서버 상한 180분, 기본 60분) */
const MINUTE_OPTIONS = [30, 40, 50, 60, 75, 90, 120, 150, 180].filter((m) => m % 10 === 0);

export default function ExamNames({ courseId, onMessage }: { courseId: string; onMessage: (m: { type: "ok" | "error"; text: string }) => void }) {
  const [exams, setExams] = useState<Exam[]>([]);
  const [name, setName] = useState("");
  const [minutes, setMinutes] = useState(60);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!courseId) return;
    let gone = false;
    api<{ exams: Exam[] }>(`/api/courses/${courseId}/exams`)
      .then((r) => !gone && setExams(r.exams))
      .catch(() => !gone && setExams([]));
    return () => {
      gone = true;
    };
  }, [courseId]);

  const locked = (e: unknown) =>
    e instanceof ApiError && (e.code === "COURSE_HAS_BLOCKS" || e.code === "COURSE_HAS_RECORDS")
      ? "이미 계획이 있는 과목은 기출을 바꿀 수 없어요 (기출 과업은 처음 계획을 만들 때 생겨요)"
      : errorText(e);

  const add = async () => {
    setBusy(true);
    try {
      const { exam } = await api<{ exam: Exam }>(`/api/courses/${courseId}/exams`, { method: "POST", body: { name: name.trim(), minutes } });
      setExams((xs) => [...xs, exam]);
      setName("");
      onMessage({ type: "ok", text: `기출 "${exam.label}"(${exam.estimated_minutes}분)을 넣었어요. 모든 중단원을 한 번씩 학습한 뒤에 풀도록 계획해요` });
    } catch (e) {
      onMessage({ type: "error", text: locked(e) });
    } finally {
      setBusy(false);
    }
  };

  const remove = async (x: Exam) => {
    if (!confirm(`기출 "${x.label}"을 지울까요?`)) return;
    setBusy(true);
    try {
      await api(`/api/courses/${courseId}/exams/${x.problem_set_id}`, { method: "DELETE" });
      setExams((xs) => xs.filter((y) => y.problem_set_id !== x.problem_set_id));
      onMessage({ type: "ok", text: `기출 "${x.label}"을 지웠어요` });
    } catch (e) {
      onMessage({ type: "error", text: locked(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="exam-names">
      <p className="step-line">풀어 볼 기출 자료의 이름만 적어 주세요. 문제마다 단원을 나눌 필요는 없어요.</p>
      <ul className="exam-list">
        {exams.map((x) => (
          <li key={x.problem_set_id}>
            <strong>{x.label}</strong>
            <span className="label num">{x.estimated_minutes}분</span>
            <button type="button" className="exam-x" disabled={busy} aria-label={`기출 ${x.label} 지우기`} title="지우기" onClick={() => void remove(x)}>×</button>
          </li>
        ))}
        {exams.length === 0 && <li className="muted small">아직 넣은 기출이 없어요. 없으면 비워 두어도 돼요(학습 → 복습으로 계획).</li>}
      </ul>
      <form
        className="add-form"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <input required placeholder="기출 이름 (예: 2025 기말고사)" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
        <select aria-label="풀이 예상 시간" value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}>
          {MINUTE_OPTIONS.map((m) => <option key={m} value={m}>{m}분</option>)}
        </select>
        <button type="submit" className="sm" disabled={busy || !courseId || !name.trim()}>추가</button>
      </form>
      <p className="label" style={{ marginTop: 10 }}>기출문제풀이는 그 과목의 모든 중단원을 한 번씩 학습한 뒤에 놓여요. 실라버스를 먼저 올려 주세요.</p>
    </div>
  );
}
