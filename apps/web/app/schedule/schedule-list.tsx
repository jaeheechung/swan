"use client";
// S02 스케줄: 날짜별 돌 줄(블록 하나 = 돌 하나), 블록 → S04, 보류 후보. 디자인: docs/design/stone
// TODO(프론트 파트): 오늘/전체 기간 보기, 지난 배정의 수행 여부 확인 흐름(§4.7 하루 정리 UX — 미기록과 미수행 구별)
// TODO(프론트 파트): 상시 추가 블록 요청 창구(F09) 화면, 핵심 충돌 시 두 후보 비교·선택(F11) 화면
// TODO(백엔드 파트): 추가 블록 요청 API·F11 선택 반영 API 없음 (에이전트의 buildExtraTasks mock은 있음)
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, errorText } from "@/lib/client/api";
import { ACTIVITY_LABEL, courseColor, formatDate, formatPercent, formatTime, HOLD_REASON_LABEL, kstDateKey, TIER_LABEL } from "@/lib/client/format";
import type { ScheduleView } from "@/lib/server/views";
import { Stone } from "../stone";

/** 블록 길이로 돌 크기를 정함 (최대 60분) */
const stoneSize = (start: string, end: string) => 24 + (Math.min(60, (new Date(end).getTime() - new Date(start).getTime()) / 60_000) / 60) * 10;

export default function ScheduleList() {
  const [view, setView] = useState<ScheduleView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (method: "GET" | "POST") => {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ schedule: ScheduleView }>(method === "GET" ? "/api/schedule" : "/api/replan", { method });
      setView(r.schedule);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load("GET");
  }, [load]);

  const days = new Map<string, ScheduleView["blocks"]>();
  for (const b of view?.blocks ?? []) {
    const key = kstDateKey(b.start);
    days.set(key, [...(days.get(key) ?? []), b]);
  }
  const today = view ? kstDateKey(view.now) : null;
  const nowMs = view ? new Date(view.now).getTime() : 0;

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <div className="eyebrow">스케줄</div>
          <h1>공부할 돌</h1>
          <p className="sub">수행률을 기록하거나 가용시간을 바꾸면 자동으로 다시 계산됩니다.</p>
        </div>
        <button className="primary" disabled={busy} onClick={() => load("POST")}>↻ 재계획</button>
      </header>
      {error && <p className="notice error">{error}</p>}
      {!view && !error && <p className="muted">불러오는 중…</p>}
      {view && view.blocks.length === 0 && (
        <div className="card empty">
          <strong>배정된 블록이 없습니다</strong>
          <p>계획을 아직 만들지 않았다면 <Link href="/plan/new">계획 만들기</Link>에서 시작하세요.</p>
          <p className="small">시드 데이터를 막 넣었다면 블록은 있지만 아직 배치 전입니다. 재계획을 누르면 배치됩니다.</p>
          <button className="primary" disabled={busy} onClick={() => load("POST")} style={{ marginTop: 8 }}>지금 재계획</button>
        </div>
      )}

      {[...days.entries()].map(([day, blocks]) => (
        <section key={day} className="day">
          <div className="day-head">
            <h2>{formatDate(blocks[0]!.start)}</h2>
            {day === today && <span className="badge partial">오늘</span>}
            <span className="muted small">블록 {blocks.length}개</span>
          </div>
          <div className="timeline">
            {blocks.map((b) => {
              const isNow = !b.is_past && new Date(b.start).getTime() <= nowMs;
              return (
                <div key={b.block_id} className={`slot${b.is_past ? " past" : ""}${isNow ? " now" : ""}`}>
                  <div className="slot-time">
                    {formatTime(b.start)}
                    <span className="end">{formatTime(b.end)}</span>
                  </div>
                  <div className="slot-stone">
                    <Stone
                      seed={b.block_id}
                      size={stoneSize(b.start, b.end) * (isNow ? 1.12 : 1)}
                      fill={(100 - b.task.remaining_percent) / 100}
                      color={courseColor(b.task.course_id)}
                      focus={isNow}
                      memo={!!b.task.resume_note}
                    />
                  </div>
                  <Link href={`/run/${b.task_id}?block=${b.block_id}`} className="block">
                    <div className="row">
                      <span className="dot" style={{ background: courseColor(b.task.course_id) }} />
                      <strong className="small">{b.task.course_name}</strong>
                      <span className={`badge act-${b.task.activity}`}>{ACTIVITY_LABEL[b.task.activity]} {b.task.round_no}차</span>
                      <span className="badge">{TIER_LABEL[b.task.tier]}</span>
                      {isNow && <span className="badge partial">진행 시간</span>}
                      {b.is_past && <span className="badge">지난 배정</span>}
                    </div>
                    <div className="title">{b.task.instruction_text ?? b.task.scope_labels.join(", ")}</div>
                    <div className="meta">
                      범위 {b.task.scope_labels.join(", ")} · 잔여 {formatPercent(b.task.remaining_percent)}
                      {b.task.resume_note && <> · 메모: {b.task.resume_note}</>}
                    </div>
                  </Link>
                </div>
              );
            })}
          </div>
        </section>
      ))}

      {view && view.holds.length > 0 && (
        <section className="card">
          <div className="card-head">
            <h2>보류 후보 <span className="muted small">F10</span></h2>
            <span className="badge hold">{view.holds.length}개</span>
          </div>
          <p className="muted small">기한·가용시간 안에 배치하지 못한 블록입니다. 삭제되거나 완료된 것이 아니며, 여유가 생기면 다시 배치됩니다.</p>
          <ul className="plain">
            {view.holds.map((h) => (
              <li key={h.task_id}>
                <div className="row">
                  <Stone seed={h.task_id} size={20} fill={0} color={courseColor(h.task.course_id)} hold />
                  <span className="badge hold">{HOLD_REASON_LABEL[h.reason]}</span>
                  <span>{h.task.course_name}</span>
                  <span className={`badge act-${h.task.activity}`}>{ACTIVITY_LABEL[h.task.activity]} {h.task.round_no}차</span>
                  <Link href={`/run/${h.task_id}`}>{h.task.instruction_text ?? h.task.scope_labels.join(", ")}</Link>
                </div>
                <div className="muted small">잔여 {formatPercent(h.task.remaining_percent)}{h.task.resume_note && <> · 메모: {h.task.resume_note}</>}</div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
