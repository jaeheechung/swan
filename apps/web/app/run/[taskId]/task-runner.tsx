"use client";
// S04 과업 수행 (최소 UI). TODO(프론트 파트): 원형 타이머·추가시간 표시(반대 방향)·디자인
import type { ExecutionSession } from "@swan/db";
import { computeActiveSeconds } from "@swan/db/timer";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, errorText } from "@/lib/client/api";
import { ACTIVITY_LABEL, formatDate, formatDuration, formatDurationWords, formatPercent, formatTime, HOLD_REASON_LABEL, TIER_LABEL } from "@/lib/client/format";
import type { getTaskDetail, submitProgressAndReplan } from "@/lib/server/planning";
import { remainingEstimate } from "@/lib/shared/plan-math";

type TaskDetail = Awaited<ReturnType<typeof getTaskDetail>>;
type ProgressResponse = Awaited<ReturnType<typeof submitProgressAndReplan>>;

/** 실제 학습 60분에 완료 여부를 확인 (§4.4). 그 뒤는 추가시간으로 이어서 셈 */
const CHECK_SECONDS = 60 * 60;

/** 요청 ID. crypto.randomUUID는 https·localhost에서만 있으므로 LAN(http) 테스트용 대체값을 둠 */
function newRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `req-${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export default function TaskRunner({ taskId, blockId }: { taskId: string; blockId: string | null }) {
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [session, setSession] = useState<ExecutionSession | null>(null);
  const [now, setNow] = useState(() => new Date().toISOString());
  // 입력칸의 원문. 비어 있으면 제출하지 않음 (빈칸이 0%로 기록되지 않도록)
  const [percentText, setPercentText] = useState("");
  const [note, setNote] = useState("");
  // 같은 응답을 한 번만 적용하기 위한 요청 ID. 성공하기 전까지는 재전송해도 같은 값을 씀
  const [requestId, setRequestId] = useState(newRequestId);
  const [result, setResult] = useState<ProgressResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const d = await api<TaskDetail>(`/api/tasks/${taskId}`);
    setDetail(d);
    // 구현 가정: 새로고침하면 진행 중 세션만 이어받음. 종료한 세션의 수행률은 그 화면에서 바로 입력
    setSession((s) => d.active_session ?? (s?.status === "ENDED" ? s : null));
  }, [taskId]);

  useEffect(() => {
    load().catch((e) => setError(errorText(e)));
  }, [load]);

  useEffect(() => {
    if (session?.status !== "RUNNING") return;
    const t = setInterval(() => setNow(new Date().toISOString()), 1000);
    return () => clearInterval(t);
  }, [session?.status]);

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const start = () =>
    run(async () => {
      setResult(null);
      const r = await api<{ session: ExecutionSession }>(`/api/tasks/${taskId}/sessions`, { method: "POST", body: { block_id: blockId } });
      setSession(r.session);
      setNow(new Date().toISOString());
    });

  const timerEvent = (type: "PAUSE" | "RESUME" | "END") =>
    run(async () => {
      const r = await api<{ session: ExecutionSession }>(`/api/sessions/${session!.session_id}/events`, { method: "POST", body: { type } });
      setSession(r.session);
      setNow(new Date().toISOString());
    });

  const submitProgress = () =>
    run(async () => {
      const percent = Number(percentText);
      if (!percentText.trim() || !Number.isInteger(percent) || percent < 0 || percent > 100) {
        throw new Error("수행률은 0~100 사이 정수로 입력하세요");
      }
      const r = await api<ProgressResponse>(`/api/tasks/${taskId}/progress`, {
        method: "POST",
        body: {
          request_id: requestId,
          session_id: session?.status === "ENDED" ? session.session_id : null,
          progress_percent: percent,
          note: note.trim() || null,
        },
      });
      setResult(r);
      setRequestId(newRequestId());
      setSession(null);
      setPercentText("");
      setNote("");
      await load();
    });

  if (!detail) return <section>{error ? <p className="error">{error}</p> : <p className="muted">불러오는 중…</p>}</section>;

  const { task, course, meta } = detail;
  const elapsed = session ? (session.status === "ENDED" ? session.active_seconds : computeActiveSeconds(session.events, now)) : 0;
  const active = session && session.status !== "ENDED";
  const done = task.remaining_percent === 0;
  const lastRecord = result && !result.duplicate ? result.record : null;

  return (
    <section>
      <h1>S04 과업 수행</h1>
      <p><Link href="/schedule">← 스케줄</Link> · <Link href="/tasks">전체 과업</Link></p>
      {error && <p className="error">{error}</p>}

      <section className="card">
        <h2>{meta?.instruction_text ?? detail.scope_labels.join(", ")}</h2>
        <div className="row">
          <span>{course.name}</span>
          <span className="badge">{ACTIVITY_LABEL[task.activity]} {task.round_no}차</span>
          <span className="badge">{TIER_LABEL[task.tier]}</span>
          {done && <span className="badge done">완료</span>}
          {detail.hold && <span className="badge hold">보류 후보: {HOLD_REASON_LABEL[detail.hold.reason]}</span>}
        </div>
        <div>범위: {detail.scope_labels.join(", ")}</div>
        <div>
          잔여율 <strong>{formatPercent(task.remaining_percent)}</strong>
          {meta && (
            <span className="muted"> · 초기 예상 {meta.estimated_minutes}분 · 잔여 예상 약 {remainingEstimate(meta.estimated_minutes, task.remaining_percent)}분</span>
          )}
        </div>
        <div className="muted">누적 실제 학습시간 {formatDurationWords(detail.total_active_seconds)}</div>
        {task.resume_note && <div>이어할 메모: <strong>{task.resume_note}</strong></div>}
      </section>

      <section className="card">
        <h2>타이머 (F06)</h2>
        <div className="timer">{formatDuration(elapsed)}</div>
        {active && elapsed >= CHECK_SECONDS && (
          <p className="warn">실제 학습 60분이 지났습니다. 완료 여부를 확인하세요. 계속하면 추가시간 {formatDuration(elapsed - CHECK_SECONDS)}으로 이어서 기록됩니다.</p>
        )}
        <div className="row">
          {/* 종료한 세션의 수행률을 입력하기 전에는 새 세션을 시작하지 않음 (세션당 수행률 하나) */}
          {!session && <button className="primary" disabled={busy || done} onClick={start}>시작</button>}
          {session?.status === "RUNNING" && <button disabled={busy} onClick={() => timerEvent("PAUSE")}>정지</button>}
          {session?.status === "PAUSED" && <button disabled={busy} onClick={() => timerEvent("RESUME")}>재개</button>}
          {active && <button disabled={busy} onClick={() => timerEvent("END")}>종료</button>}
        </div>
        <p className="muted">정지한 시간은 공부 시간에서 빠집니다. 종료는 세션의 끝일 뿐 100% 완료가 아닙니다.</p>
      </section>

      <section className="card">
        <h2>수행률·메모 (F07)</h2>
        {done ? (
          <p className="ok">이 블록은 완료됐습니다 (잔여율 0).</p>
        ) : active ? (
          <p className="muted">타이머를 종료한 뒤 수행률을 입력하세요.</p>
        ) : (
          <>
            <p className="muted">
              이번 수행률은 <strong>현재 남은 분량({formatPercent(task.remaining_percent)}) 기준</strong>입니다. 0%는 잔여량을 그대로 둡니다.
              {!session && " (타이머 없이 지난 과업의 수행 여부만 기록할 수도 있습니다)"}
            </p>
            <div className="row">
              <input type="range" min={0} max={100} step={1} value={percentText === "" ? 0 : Number(percentText) || 0} onChange={(e) => setPercentText(e.target.value)} aria-label="이번 수행률 슬라이더" />
              <input type="number" min={0} max={100} step={1} value={percentText} onChange={(e) => setPercentText(e.target.value)} placeholder="0~100" style={{ width: 80 }} aria-label="이번 수행률" />
              %
            </div>
            <label>
              메모 (선택 — 남은 내용·이어할 위치. 비워두면 기존 메모 유지)
              <textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder={task.resume_note ?? "예: 5번의 마지막 계산을 다시 볼 것"} />
            </label>
            <button className="primary" disabled={busy || percentText.trim() === ""} onClick={submitProgress}>기록하고 재계획</button>
          </>
        )}
        {lastRecord && (
          <p className="ok">
            기록했습니다: 잔여 {formatPercent(lastRecord.remaining_before)} → {formatPercent(lastRecord.remaining_after)}
            {lastRecord.remaining_after === 0 ? " (완료)" : " — 남은 분량은 메모와 함께 다시 배치했습니다"}
          </p>
        )}
        {result?.duplicate && <p className="muted">이미 적용된 응답이라 다시 적용하지 않았습니다.</p>}
      </section>

      <section className="card">
        <h2>배정</h2>
        <ul className="plain">
          {detail.blocks.map((b) => (
            <li key={b.block_id}>
              {formatDate(b.start)} {formatTime(b.start)}–{formatTime(b.end)}
              {b.block_id === blockId && <span className="badge">지금 연 배정</span>}
            </li>
          ))}
          {detail.blocks.length === 0 && <li className="muted">배정 없음</li>}
        </ul>
        <h3>수행 기록</h3>
        <ul className="plain">
          {detail.progress_records.map((r) => (
            <li key={r.record_id}>
              {formatDate(r.created_at)} {formatTime(r.created_at)} · 수행 {r.progress_percent}% · 잔여 {formatPercent(r.remaining_before)} → {formatPercent(r.remaining_after)}
              {r.note && <> · {r.note}</>}
            </li>
          ))}
          {detail.progress_records.length === 0 && <li className="muted">기록 없음</li>}
        </ul>
      </section>
    </section>
  );
}
