"use client";
// S04 과업 수행 — 디자인: docs/design/stone (05 수행·수행률)
// 왼쪽: 그날의 돌 길(이 블록이 반짝 돌), 가운데: 뽀모도로 돌 타이머, 오른쪽: 이번 수행률·남은 분량·메모, 아래: 수행 기록
// 타이머 종료 ≠ 100% 완료. 수행률 0% ≠ 완료. 잔여율 미리보기도 applyProgress(코드)로만 계산 (§9)
import { applyProgress } from "@swan/contracts";
import { studyDayKey } from "@swan/scheduler/study-day";
import type { ExecutionSession } from "@swan/db";
import { computeActiveSeconds } from "@swan/db/timer";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, errorText } from "@/lib/client/api";
import {
  ACTIVITY_LABEL,
  formatDate,
  formatDayKey,
  formatDuration,
  formatDurationWords,
  formatPercent,
  formatStudyRange,
  formatTime,
  HOLD_REASON_LABEL,
  kstDateKey,
  newRequestId,
} from "@/lib/client/format";
import type { getTaskDetail, submitProgressAndReplan } from "@/lib/server/planning";
import type { ScheduleView } from "@/lib/server/views";
import { remainingEstimate } from "@/lib/shared/plan-math";
import { PomoStone, Stone } from "../../stone";
import { useCourseColor } from "../../course-colors";

type TaskDetail = Awaited<ReturnType<typeof getTaskDetail>>;
type ProgressResponse = Awaited<ReturnType<typeof submitProgressAndReplan>>;
type Block = ScheduleView["blocks"][number];

/** 실제 학습 60분에 완료 여부를 확인 (§4.4). 그 뒤는 추가시간으로 이어서 셈 */
const CHECK_SECONDS = 60 * 60;

export default function TaskRunner({ taskId, blockId }: { taskId: string; blockId: string | null }) {
  const courseColor = useCourseColor();
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [dayBlocks, setDayBlocks] = useState<Block[]>([]);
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
  // 수행 기록 정정(§11, 구현 가정): 고치는 중인 기록 하나와 입력값
  const [editing, setEditing] = useState<{ id: string; percentText: string; note: string } | null>(null);
  const [edited, setEdited] = useState<string | null>(null);

  const load = useCallback(async () => {
    const d = await api<TaskDetail>(`/api/tasks/${taskId}`);
    setDetail(d);
    // 구현 가정: 새로고침하면 진행 중 세션만 이어받음. 종료한 세션의 수행률은 그 화면에서 바로 입력
    setSession((s) => d.active_session ?? (s?.status === "ENDED" ? s : null));
  }, [taskId]);

  // 왼쪽 돌 길: 이 배정이 있는 날(없으면 오늘)의 블록들
  const loadDay = useCallback(async () => {
    const { schedule } = await api<{ schedule: ScheduleView }>("/api/schedule");
    const mine = schedule.blocks.find((b) => b.block_id === blockId) ?? schedule.blocks.find((b) => b.task_id === taskId && !b.is_past);
    const key = studyDayKey(mine?.start ?? schedule.now);
    setDayBlocks(schedule.blocks.filter((b) => studyDayKey(b.start) === key));
  }, [blockId, taskId]);

  useEffect(() => {
    load().catch((e) => setError(errorText(e)));
    loadDay().catch(() => setDayBlocks([]));
  }, [load, loadDay]);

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
          block_id: session?.status === "ENDED" ? session.block_id : blockId,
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
      await loadDay().catch(() => undefined);
    });

  const saveEdit = () =>
    run(async () => {
      const e = editing!;
      const percent = Number(e.percentText);
      if (!e.percentText.trim() || !Number.isInteger(percent) || percent < 0 || percent > 100) {
        throw new Error("수행률은 0~100 사이 정수로 입력하세요");
      }
      const r = await api<{ task: { remaining_percent: number } }>(`/api/tasks/${taskId}/progress/${e.id}`, {
        method: "PATCH",
        body: { progress_percent: percent, note: e.note.trim() || null },
      });
      setEditing(null);
      setResult(null);
      setEdited(`기록을 고쳤어요. 뒤 기록까지 다시 계산해서 지금 잔여는 ${formatPercent(r.task.remaining_percent)}예요 · 계획도 다시 맞췄어요`);
      await load();
      await loadDay().catch(() => undefined);
    });

  if (!detail)
    return <div className="page">{error ? <p className="notice error">{error}</p> : <p className="muted">불러오는 중…</p>}</div>;

  const { task, course, meta } = detail;
  const elapsed = session ? (session.status === "ENDED" ? session.active_seconds : computeActiveSeconds(session.events, now)) : 0;
  const active = session && session.status !== "ENDED";
  const done = task.remaining_percent === 0;
  const lastRecord = result && !result.duplicate ? result.record : null;
  const over = Math.max(0, elapsed - CHECK_SECONDS);
  const mainRatio = Math.min(elapsed, CHECK_SECONDS) / CHECK_SECONDS;
  const extraRatio = over > 0 ? (over % CHECK_SECONDS || CHECK_SECONDS) / CHECK_SECONDS : 0;
  const statusLabel =
    session?.status === "RUNNING" ? "공부 중" : session?.status === "PAUSED" ? "일시정지 · 정지 시간은 빼요" : session?.status === "ENDED" ? "세션 끝냄" : "시작 전";
  const color = courseColor(course.course_id);
  const title = meta?.instruction_text ?? detail.scope_labels.join(", ");
  const percent = Number(percentText);
  const percentValid = percentText.trim() !== "" && Number.isInteger(percent) && percent >= 0 && percent <= 100;
  const after = percentValid ? applyProgress(task.remaining_percent, percent) : null;
  const sessionCount = detail.progress_records.length + (session ? 1 : 0);

  return (
    <div className="run">
      <StonePath blocks={dayBlocks} taskId={taskId} blockId={blockId} />

      <div className="run-main">
        <header className="run-head">
          <div>
            <span className="label">
              <span className="dot" style={{ background: color, marginRight: 6 }} />
              {course.name} · {ACTIVITY_LABEL[task.activity]} {task.round_no}차{sessionCount > 0 && ` · ${sessionCount}번째 세션`}
            </span>
            <h1 className="run-title">{title}</h1>
            <p className="lead">{detail.scope_labels.join(", ")}{meta && ` · 처음 예상 ${meta.estimated_minutes}분`}</p>
            <div className="row" style={{ marginTop: 6 }}>
              {done && <span className="badge done">완료</span>}
              {detail.hold && <span className="badge hold">보류: {HOLD_REASON_LABEL[detail.hold.reason]}</span>}
            </div>
          </div>
          <div className="run-memo">
            <span className="label">지난 메모</span>
            <p>{task.resume_note ?? "아직 메모가 없어요"}</p>
          </div>
        </header>
        {error && <p className="notice error">{error}</p>}

        <div className="run-grid">
          <section className="run-timer">
            <PomoStone seed={task.task_id} ratio={mainRatio} extraRatio={extraRatio} paused={session?.status === "PAUSED"} color={color}>
              <div className="ring-label">{statusLabel}</div>
              <div className="ring-time">{over > 0 ? `+${formatDuration(over)}` : formatDuration(elapsed)}</div>
              <div className="ring-label">{over > 0 ? "추가 시간 · 바깥 고리" : "실제 학습 / 60:00"}</div>
            </PomoStone>
            {active && over > 0 && <p className="notice warn small">60분이 지났어요. 완료 여부를 확인하세요. 계속하면 추가 시간으로 이어서 기록돼요.</p>}
            <div className="controls">
              {/* 종료한 세션의 수행률을 입력하기 전에는 새 세션을 시작하지 않음 (세션당 수행률 하나) */}
              {!session && <button className="lg" disabled={busy || done} onClick={start}>▶ 시작</button>}
              {session?.status === "RUNNING" && <button className="lg" disabled={busy} onClick={() => timerEvent("PAUSE")}>❚❚ 일시정지</button>}
              {session?.status === "PAUSED" && <button className="lg" disabled={busy} onClick={() => timerEvent("RESUME")}>▶ 이어서 하기</button>}
              {active && <button className="lg ghost-line" disabled={busy} onClick={() => timerEvent("END")}>■ 끝내기</button>}
            </div>
            <p className="label center">공부할수록 빗금이 차올라요. 꽉 찬 돌도 완료는 아니에요. 얼마나 했는지 따로 적어요.</p>
          </section>

          <section className="run-progress">
            <div className="row spread">
              <span className="label">이번 수행률</span>
              <span className="label">남아 있던 {formatPercent(task.remaining_percent)} 기준</span>
            </div>
            {done ? (
              <p className="big-note">이 블록은 다 했어요. 잔여 0%</p>
            ) : active ? (
              <p className="big-note">타이머를 끝낸 뒤 얼마나 했는지 적어 주세요</p>
            ) : (
              <>
                <div className="big-percent num">
                  <input
                    type="number"
                    min={0}
                    max={100}
                    step={1}
                    value={percentText}
                    onChange={(e) => setPercentText(e.target.value)}
                    style={{ width: `${Math.max(1, percentText.length) * 0.6 + 0.15}em` }}
                    placeholder="–"
                    aria-label="이번 수행률"
                  />
                  <span>%</span>
                </div>
                <input
                  type="range"
                  className="range"
                  min={0}
                  max={100}
                  step={1}
                  value={percentText === "" ? 0 : Number(percentText) || 0}
                  onChange={(e) => setPercentText(e.target.value)}
                  aria-label="이번 수행률 슬라이더"
                />
                <div className="ticks num">{[0, 25, 50, 75, 100].map((v) => <span key={v}>{v}</span>)}</div>
                <div className="hair-line" />
                <span className="label">남은 분량</span>
                <div className="remain num">
                  <span className="before">{formatPercent(task.remaining_percent)}</span>
                  <span className="arrow">→</span>
                  <span className="after">{after === null ? "—" : formatPercent(after)}</span>
                </div>
                <span className="label" style={{ marginTop: 18, display: "block" }}>메모 · 다음에 이어서</span>
                <input className="underline-input" value={note} onChange={(e) => setNote(e.target.value)} placeholder={task.resume_note ?? "예: 5번의 마지막 계산을 다시 볼 것"} />
                <button className="primary wide" disabled={busy || !percentValid} onClick={submitProgress}>기록하고 계획 다시 맞추기</button>
                {!session && <p className="label" style={{ marginTop: 8 }}>타이머 없이 지난 블록의 수행률만 적을 수도 있어요. 0%는 잔여를 그대로 둬요.</p>}
              </>
            )}
            {lastRecord && (
              <p className="notice ok small" style={{ marginTop: 14 }}>
                기록했어요: 잔여 {formatPercent(lastRecord.remaining_before)} → {formatPercent(lastRecord.remaining_after)}
                {lastRecord.remaining_after === 0 ? " (완료)" : " · 남은 분량은 메모와 함께 다시 놓았어요"}
              </p>
            )}
            {result?.duplicate && <p className="label">이미 적용된 기록이라 다시 적용하지 않았어요.</p>}
          </section>
        </div>

        <section className="run-log">
          <div className="hair-line" />
          <div className="log-grid">
            <span className="label">수행 기록</span>
            <span className="label">수행률</span>
            <span className="label">잔여</span>
            <span className="label">메모</span>
            <span />
            {detail.progress_records.map((r) => {
              const when = (
                <span className="num">
                  {formatDayKey(kstDateKey(r.created_at))} {formatTime(r.created_at)}
                  {r.edited_at && <span className="label"> · 수정됨</span>}
                </span>
              );
              if (editing?.id === r.record_id) {
                const p = Number(editing.percentText);
                const ok = editing.percentText.trim() !== "" && Number.isInteger(p) && p >= 0 && p <= 100;
                return (
                  <div key={r.record_id} className="log-row editing">
                    {when}
                    <span className="num log-percent">
                      <input
                        type="number"
                        min={0}
                        max={100}
                        step={1}
                        value={editing.percentText}
                        onChange={(e) => setEditing({ ...editing, percentText: e.target.value })}
                        aria-label="고칠 수행률"
                        autoFocus
                      />
                      %
                    </span>
                    {/* 이 기록의 갱신 전 잔여는 그대로. 뒤 기록들은 저장할 때 다시 계산 */}
                    <span className="num">{formatPercent(r.remaining_before)} → {ok ? formatPercent(applyProgress(r.remaining_before, p)) : "—"}</span>
                    <input
                      className="underline-input"
                      value={editing.note}
                      maxLength={2000}
                      onChange={(e) => setEditing({ ...editing, note: e.target.value })}
                      placeholder="메모 (선택)"
                      aria-label="고칠 메모"
                    />
                    <span className="log-actions">
                      <button className="primary sm" disabled={busy || !ok} onClick={saveEdit}>저장</button>
                      <button className="ghost sm" disabled={busy} onClick={() => setEditing(null)}>취소</button>
                    </span>
                  </div>
                );
              }
              return (
                <div key={r.record_id} className="log-row">
                  {when}
                  <span className="num">{r.progress_percent}%</span>
                  <span className="num">{formatPercent(r.remaining_before)} → {formatPercent(r.remaining_after)}</span>
                  <span className="muted">{r.note ?? ""}</span>
                  <span className="log-actions">
                    <button
                      className="sm"
                      disabled={busy || editing !== null}
                      onClick={() => {
                        setEdited(null);
                        setEditing({ id: r.record_id, percentText: String(r.progress_percent), note: r.note ?? "" });
                      }}
                    >
                      수정
                    </button>
                  </span>
                </div>
              );
            })}
            {detail.progress_records.length === 0 && <span className="muted small log-empty">아직 기록이 없어요</span>}
          </div>
          {edited && <p className="notice ok small" style={{ marginTop: 14 }}>{edited}</p>}
          {editing && <p className="label" style={{ marginTop: 10 }}>수행률을 고치면 이 기록 뒤의 기록들도 순서대로 다시 계산해요. 다른 기록의 수행률·메모는 그대로예요.</p>}
          <p className="label" style={{ marginTop: 16 }}>
            누적 학습 {formatDurationWords(detail.total_active_seconds)}
            {meta && ` · 남은 예상 ${remainingEstimate(meta.estimated_minutes, task.remaining_percent)}분`}
            {detail.blocks.length > 0 && ` · 배정 ${detail.blocks.map((b) => `${formatDate(b.start)} ${formatTime(b.start)}`).join(", ")}`}
          </p>
        </section>
      </div>
    </div>
  );
}

/* 그날의 돌을 완만한 호를 따라 놓은 길 (시안 05 왼쪽). 이 블록이 반짝 돌 */
function StonePath({ blocks, taskId, blockId }: { blocks: Block[]; taskId: string; blockId: string | null }) {
  const courseColor = useCourseColor();
  if (blocks.length === 0) return <aside className="run-path" />;
  let f = blocks.findIndex((b) => b.block_id === blockId);
  if (f < 0) f = Math.max(0, blocks.findIndex((b) => b.task_id === taskId));
  const lo = Math.max(0, f - 3);
  const shown = blocks.slice(lo, f + 4);
  const fi = f - lo;
  const R = 900;
  const APEX = 70;
  const CY = 300;
  const sizes = shown.map((_, i) => (i === fi ? 34 : 28));
  const s: number[] = [];
  s[fi] = 0;
  for (let i = fi + 1; i < shown.length; i++) s[i] = s[i - 1]! + (sizes[i - 1]! + sizes[i]!) * 0.8 + 18;
  for (let i = fi - 1; i >= 0; i--) s[i] = s[i + 1]! - (sizes[i + 1]! + sizes[i]!) * 0.8 - 18;
  const at = (v: number) => [APEX - R * (1 - Math.cos(v / R)), CY + R * Math.sin(v / R)] as const;
  const from = (s[0] ?? 0) - 70;
  const to = (s.at(-1) ?? 0) + 70;
  let d = "";
  for (let v = from; v <= to; v += 8) {
    const [x, y] = at(v);
    d += `${d ? " L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`;
  }
  return (
    <aside className="run-path">
      <svg className="path-line" viewBox="0 0 300 600" aria-hidden>
        <path d={d} fill="none" stroke="currentColor" strokeWidth={1.8} strokeDasharray="7 8" strokeLinecap="round" />
      </svg>
      {shown.map((b, i) => {
        const [x, y] = at(s[i]!);
        const isF = i === fi;
        const k = i - fi;
        const fade = Math.abs(k) === 1 ? 0.7 : 0.32;
        // 글자는 돌 높이가 아니라 지금 블록을 기준으로 위아래에 고정 간격으로 둠 (겹치지 않게)
        const labelY = CY + (k < 0 ? -50 - 38 * -k : 58 + 38 * k);
        return (
          <div key={b.block_id}>
            <span className="path-stone" style={{ left: x, top: y }}>
              <Stone
                seed={b.block_id}
                size={sizes[i]! * 0.85}
                minutes={(new Date(b.end).getTime() - new Date(b.start).getTime()) / 60_000}
                fill={(100 - b.task.remaining_percent) / 100}
                color={courseColor(b.task.course_id)}
                focus={isF}
                memo={!!b.task.resume_note}
                unrecorded={b.review_status === "UNRECORDED" && b.task.remaining_percent > 0}
              />
            </span>
            {isF ? (
              <div className="path-label focus" style={{ top: CY }}>
                <span className="label num">{formatStudyRange(b.start, b.end, studyDayKey(b.start))}</span>
                <strong>{b.task.instruction_text ?? b.task.scope_labels.join(", ")}</strong>
                <span className="label">{b.task.course_name} · {ACTIVITY_LABEL[b.task.activity]} {b.task.round_no}차</span>
              </div>
            ) : (
              Math.abs(k) <= 2 && (
                <Link href={`/run/${b.task_id}?block=${b.block_id}`} className="path-label" style={{ top: labelY, opacity: fade }}>
                  {b.task.instruction_text ?? b.task.scope_labels.join(", ")}
                </Link>
              )
            )}
          </div>
        );
      })}
    </aside>
  );
}
