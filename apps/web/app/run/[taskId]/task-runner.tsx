"use client";
// S04 과업 수행 (최소 UI). TODO(프론트 파트): 원형 타이머·추가시간 표시(반대 방향)·디자인
import type { ExecutionSession } from "@swan/db";
import { computeActiveSeconds } from "@swan/db/timer";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, errorText } from "@/lib/client/api";
import { ACTIVITY_LABEL, courseColor, formatDate, formatDuration, formatDurationWords, formatPercent, formatTime, HOLD_REASON_LABEL, TIER_LABEL } from "@/lib/client/format";
import type { getTaskDetail, submitProgressAndReplan } from "@/lib/server/planning";
import { remainingEstimate } from "@/lib/shared/plan-math";

type TaskDetail = Awaited<ReturnType<typeof getTaskDetail>>;
type ProgressResponse = Awaited<ReturnType<typeof submitProgressAndReplan>>;

/** 실제 학습 60분에 완료 여부를 확인 (§4.4). 그 뒤는 추가시간으로 이어서 셈 */
const CHECK_SECONDS = 60 * 60;
const RING_R = 104;
const RING_C = 2 * Math.PI * RING_R;
const EXTRA_C = 2 * Math.PI * (RING_R - 20);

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

  if (!detail)
    return (
      <div className="page">{error ? <p className="notice error">{error}</p> : <p className="muted">불러오는 중…</p>}</div>
    );

  const { task, course, meta } = detail;
  const elapsed = session ? (session.status === "ENDED" ? session.active_seconds : computeActiveSeconds(session.events, now)) : 0;
  const active = session && session.status !== "ENDED";
  const done = task.remaining_percent === 0;
  const lastRecord = result && !result.duplicate ? result.record : null;
  const over = Math.max(0, elapsed - CHECK_SECONDS);
  const mainRatio = Math.min(elapsed, CHECK_SECONDS) / CHECK_SECONDS;
  const extraRatio = over > 0 ? (over % CHECK_SECONDS || CHECK_SECONDS) / CHECK_SECONDS : 0;
  const statusLabel = session?.status === "RUNNING" ? "공부 중" : session?.status === "PAUSED" ? "일시정지" : session?.status === "ENDED" ? "세션 종료" : "대기";
  const color = courseColor(course.course_id);

  return (
    <div className="page">
      <p className="small"><Link href="/schedule">← 스케줄</Link> · <Link href="/tasks">전체 과업</Link></p>
      <header className="page-head">
        <div>
          <div className="eyebrow">S04 과업 수행</div>
          <h1>{meta?.instruction_text ?? detail.scope_labels.join(", ")}</h1>
          <div className="row" style={{ marginTop: 8 }}>
            <span className="dot" style={{ background: color }} />
            <strong>{course.name}</strong>
            <span className={`badge act-${task.activity}`}>{ACTIVITY_LABEL[task.activity]} {task.round_no}차</span>
            <span className="badge">{TIER_LABEL[task.tier]}</span>
            {done && <span className="badge done">완료</span>}
            {detail.hold && <span className="badge hold">보류 후보: {HOLD_REASON_LABEL[detail.hold.reason]}</span>}
          </div>
        </div>
      </header>
      {error && <p className="notice error">{error}</p>}

      <div className="runner">
        <section className="card">
          <div className="card-head">
            <h2>타이머 <span className="muted small">F06</span></h2>
            <span className={`badge${session?.status === "RUNNING" ? " partial" : ""}`}>{statusLabel}</span>
          </div>
          <div className="ring-wrap">
            <div className="ring">
              <svg viewBox="0 0 240 240" aria-hidden>
                <circle className="track" cx="120" cy="120" r={RING_R} fill="none" strokeWidth="14" />
                <circle className="main" cx="120" cy="120" r={RING_R} fill="none" strokeWidth="14" strokeLinecap="round"
                  strokeDasharray={RING_C} strokeDashoffset={RING_C * (1 - mainRatio)} />
                {/* 추가시간은 반대 방향으로 그림 (§4.4) */}
                {over > 0 && (
                  <circle className="extra" cx="120" cy="120" r={RING_R - 20} fill="none" strokeWidth="8" strokeLinecap="round"
                    transform="matrix(1 0 0 -1 0 240)" strokeDasharray={EXTRA_C} strokeDashoffset={EXTRA_C * (1 - extraRatio)} />
                )}
              </svg>
              <div className="ring-center">
                <div className="ring-label">실제 학습시간</div>
                <div className="ring-time">{formatDuration(elapsed)}</div>
                {over > 0 ? <div className="ring-extra">추가 +{formatDuration(over)}</div> : <div className="ring-label">/ 60:00</div>}
              </div>
            </div>
          </div>
          {active && over > 0 && (
            <p className="notice warn small">실제 학습 60분이 지났습니다. 완료 여부를 확인하세요. 계속하면 추가시간으로 이어서 기록됩니다.</p>
          )}
          <div className="controls">
            {/* 종료한 세션의 수행률을 입력하기 전에는 새 세션을 시작하지 않음 (세션당 수행률 하나) */}
            {!session && <button className="primary lg" disabled={busy || done} onClick={start}>▶ 시작</button>}
            {session?.status === "RUNNING" && <button className="lg" disabled={busy} onClick={() => timerEvent("PAUSE")}>❚❚ 정지</button>}
            {session?.status === "PAUSED" && <button className="primary lg" disabled={busy} onClick={() => timerEvent("RESUME")}>▶ 재개</button>}
            {active && <button className="lg" disabled={busy} onClick={() => timerEvent("END")}>■ 종료</button>}
          </div>
          <p className="muted small" style={{ textAlign: "center" }}>정지한 시간은 공부 시간에서 빠집니다. 종료는 세션의 끝일 뿐 100% 완료가 아닙니다.</p>
        </section>

        <div>
          <section className="card">
            <h2>현재 상태</h2>
            <div className="bar good"><span style={{ width: `${100 - task.remaining_percent}%` }} /></div>
            <div className="stats">
              <div className="stat"><span className="k">잔여율</span><span className="v">{formatPercent(task.remaining_percent)}</span></div>
              <div className="stat">
                <span className="k">잔여 예상</span>
                <span className="v">{meta ? `${remainingEstimate(meta.estimated_minutes, task.remaining_percent)}분` : "—"}</span>
              </div>
              <div className="stat"><span className="k">누적 학습</span><span className="v">{formatDurationWords(detail.total_active_seconds)}</span></div>
            </div>
            <div className="muted small">범위: {detail.scope_labels.join(", ")}{meta && <> · 초기 예상 {meta.estimated_minutes}분</>}</div>
            {task.resume_note && <div className="memo">📌 이어할 메모: <strong>{task.resume_note}</strong></div>}
          </section>

          <section className="card">
            <h2>수행률·메모 <span className="muted small">F07</span></h2>
            {done ? (
              <p className="notice ok">이 블록은 완료됐습니다 (잔여율 0).</p>
            ) : active ? (
              <p className="muted">타이머를 종료한 뒤 수행률을 입력하세요.</p>
            ) : (
              <>
                <p className="muted small">
                  이번 수행률은 <strong>현재 남은 분량({formatPercent(task.remaining_percent)}) 기준</strong>입니다. 0%는 잔여량을 그대로 둡니다.
                  {!session && " 타이머 없이 지난 과업의 수행 여부만 기록할 수도 있습니다."}
                </p>
                <div className="percent-input">
                  <input type="range" min={0} max={100} step={1} value={percentText === "" ? 0 : Number(percentText) || 0} onChange={(e) => setPercentText(e.target.value)} aria-label="이번 수행률 슬라이더" />
                  <input type="number" min={0} max={100} step={1} value={percentText} onChange={(e) => setPercentText(e.target.value)} placeholder="0~100" aria-label="이번 수행률" />
                  <strong>%</strong>
                </div>
                <label>
                  메모 <span className="muted small">(선택 — 남은 내용·이어할 위치. 비워두면 기존 메모 유지)</span>
                  <textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder={task.resume_note ?? "예: 5번의 마지막 계산을 다시 볼 것"} />
                </label>
                <button className="primary" disabled={busy || percentText.trim() === ""} onClick={submitProgress} style={{ width: "100%", marginTop: 8 }}>기록하고 재계획</button>
              </>
            )}
            {lastRecord && (
              <p className="notice ok small" style={{ marginTop: 12 }}>
                기록했습니다: 잔여 {formatPercent(lastRecord.remaining_before)} → {formatPercent(lastRecord.remaining_after)}
                {lastRecord.remaining_after === 0 ? " (완료)" : " — 남은 분량은 메모와 함께 다시 배치했습니다"}
              </p>
            )}
            {result?.duplicate && <p className="muted small">이미 적용된 응답이라 다시 적용하지 않았습니다.</p>}
          </section>
        </div>
      </div>

      <div className="grid-2">
        <section className="card">
          <h2>배정</h2>
          <ul className="plain">
            {detail.blocks.map((b) => (
              <li key={b.block_id} className="row spread">
                <span>{formatDate(b.start)} <strong>{formatTime(b.start)}–{formatTime(b.end)}</strong></span>
                {b.block_id === blockId && <span className="badge partial">지금 연 배정</span>}
              </li>
            ))}
            {detail.blocks.length === 0 && <li className="muted">배정 없음</li>}
          </ul>
        </section>
        <section className="card">
          <h2>수행 기록</h2>
          <ul className="plain">
            {detail.progress_records.map((r) => (
              <li key={r.record_id} className="small">
                <div className="row spread">
                  <span className="muted">{formatDate(r.created_at)} {formatTime(r.created_at)}</span>
                  <span>수행 <strong>{r.progress_percent}%</strong> · 잔여 {formatPercent(r.remaining_before)} → {formatPercent(r.remaining_after)}</span>
                </div>
                {r.note && <div className="muted">{r.note}</div>}
              </li>
            ))}
            {detail.progress_records.length === 0 && <li className="muted small">기록 없음</li>}
          </ul>
        </section>
      </div>
    </div>
  );
}
