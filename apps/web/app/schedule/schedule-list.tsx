"use client";
// S02 스케줄 (최소 UI): 날짜별 시각 목록, 블록 → S04, 보류 후보.
// TODO(프론트 파트): 오늘/전체 기간 보기, 디자인, 지난 배정의 수행 여부 확인 흐름(§4.7 하루 정리 UX — 미기록과 미수행 구별)
// TODO(프론트 파트): 상시 추가 블록 요청 창구(F09) 화면, 핵심 충돌 시 두 후보 비교·선택(F11) 화면
// TODO(백엔드 파트): 추가 블록 요청 API·F11 선택 반영 API 없음 (에이전트의 buildExtraTasks mock은 있음)
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, errorText } from "@/lib/client/api";
import { ACTIVITY_LABEL, formatDate, formatPercent, formatTime, HOLD_REASON_LABEL, kstDateKey, TIER_LABEL } from "@/lib/client/format";
import type { ScheduleView } from "@/lib/server/views";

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

  return (
    <section>
      <h1>S02 스케줄</h1>
      <div className="row">
        <button disabled={busy} onClick={() => load("POST")}>재계획</button>
        <span className="muted">수행률을 기록하거나 가용시간을 바꾸면 자동으로 다시 계산됩니다.</span>
      </div>
      {error && <p className="error">{error}</p>}
      {view && view.blocks.length === 0 && (
        <p className="muted">
          배정된 블록이 없습니다. <Link href="/plan/new">S01 계획 만들기</Link>에서 계획을 생성하세요.
        </p>
      )}

      {[...days.entries()].map(([day, blocks]) => (
        <section key={day} className="card">
          <h2>{formatDate(blocks[0]!.start)}</h2>
          <ul className="plain">
            {blocks.map((b) => (
              <li key={b.block_id} className={b.is_past ? "past" : undefined}>
                <div className="row">
                  <strong>{formatTime(b.start)}–{formatTime(b.end)}</strong>
                  <span>{b.task.course_name}</span>
                  <span className="badge">{ACTIVITY_LABEL[b.task.activity]} {b.task.round_no}차</span>
                  <span className="badge">{TIER_LABEL[b.task.tier]}</span>
                  {b.is_past && <span className="muted">지난 배정</span>}
                </div>
                <div>
                  <Link href={`/run/${b.task_id}?block=${b.block_id}`}>{b.task.instruction_text ?? b.task.scope_labels.join(", ")}</Link>
                </div>
                <div className="muted">
                  범위: {b.task.scope_labels.join(", ")} · 잔여 {formatPercent(b.task.remaining_percent)}
                  {b.task.resume_note && <> · 메모: {b.task.resume_note}</>}
                </div>
              </li>
            ))}
          </ul>
        </section>
      ))}

      {view && view.holds.length > 0 && (
        <section className="card">
          <h2>보류 후보 (F10)</h2>
          <p className="muted">기한·가용시간 안에 배치하지 못한 블록입니다. 삭제되거나 완료된 것이 아니며, 여유가 생기면 다시 배치됩니다.</p>
          <ul className="plain">
            {view.holds.map((h) => (
              <li key={h.task_id}>
                <div className="row">
                  <span className="badge hold">{HOLD_REASON_LABEL[h.reason]}</span>
                  <span>{h.task.course_name}</span>
                  <span className="badge">{ACTIVITY_LABEL[h.task.activity]} {h.task.round_no}차</span>
                  <Link href={`/run/${h.task_id}`}>{h.task.instruction_text ?? h.task.scope_labels.join(", ")}</Link>
                </div>
                <div className="muted">잔여 {formatPercent(h.task.remaining_percent)}{h.task.resume_note && <> · 메모: {h.task.resume_note}</>}</div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}
