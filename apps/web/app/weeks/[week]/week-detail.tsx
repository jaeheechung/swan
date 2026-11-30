"use client";
// 주차 상세 (#212): 날짜별 고정 일정(Google 캘린더 일정 + 매주 고정된 에브리타임 수업)과 SWAN 과업을 크게 보여 줌.
// 고정 일정 지우기: '지우기'로 지우기 모드 → 지울 막대를 눌러 고름(다시 누르면 해제) → '확정'으로 지움, '취소'로 나감.
// 지운 일정은 빈 시간이 되어, 리플래닝(#213) 때 스케줄러가 그 시간을 공부에 씀. 확정 전에는 아무것도 저장하지 않음.
import { studyDayKey } from "@swan/scheduler/study-day";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, errorText } from "@/lib/client/api";
import { formatDayKey, formatMinutes, formatTime, formatWeekday, minutesBetween } from "@/lib/client/format";
import { addDays } from "@/lib/shared/class-schedule";
import { type FixedEvent, studyDayRange, weekDays } from "@/lib/shared/fixed-schedule";
import type { ScheduleView } from "@/lib/server/views";
import { useCourseColors } from "../../course-colors";
import WeekTimeline, { WeekLegend } from "../week-timeline";
import ReplanButton from "../../replan-button";

export default function WeekDetail({ monday }: { monday: string }) {
  const { courses } = useCourseColors();
  const days = weekDays(monday);
  const sunday = addDays(monday, 6);
  const [view, setView] = useState<ScheduleView | null>(null);
  const [fixed, setFixed] = useState<FixedEvent[]>([]);
  const [editing, setEditing] = useState(false);
  const [selected, setSelected] = useState<Map<string, FixedEvent>>(new Map());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ type: "ok" | "error"; text: string } | null>(null);
  // 고정 일정을 지운 뒤 아직 리플래닝하지 않음 → 알림에 '지금 리플래닝' 버튼
  const [removedPending, setRemovedPending] = useState(false);
  // 머리줄·알림의 리플래닝 버튼이 함께 쓰는 잠금
  const [replanning, setReplanning] = useState(false);
  /** 리플래닝 결과 반영: 지운 시간도 이미 반영됐으므로 '지금 리플래닝' 알림을 거둠 */
  const afterReplan = (v: ScheduleView, summary: string, fromNotice: boolean) => {
    setView(v);
    setRemovedPending(false);
    setMessage(fromNotice ? { type: "ok", text: `지운 시간을 반영해 ${summary}` } : null);
  };

  // 서버가 월~일 학습일(월 06:00 ~ 다음 월 06:00)과 겹치는 고정 일정만 돌려줌
  const loadFixed = useCallback(
    () => api<{ items: FixedEvent[] }>(`/api/fixed-schedule?from=${monday}&to=${sunday}`).then((r) => setFixed(r.items)),
    [monday, sunday],
  );

  useEffect(() => {
    setEditing(false);
    setSelected(new Map());
    // 고정 일정을 못 받아도 과업은 보여 줌
    api<{ schedule: ScheduleView }>("/api/schedule")
      .then((s) => setView(s.schedule))
      .catch((e) => setMessage({ type: "error", text: errorText(e) }));
    loadFixed().catch((e) => setMessage({ type: "error", text: `고정 일정(수업·캘린더)을 불러오지 못했어요: ${errorText(e)}` }));
  }, [loadFixed]);

  const [weekStart, weekEnd] = studyDayRange(monday, sunday);
  const blocks = useMemo(
    () => (view?.blocks ?? []).filter((b) => Date.parse(b.start) < weekEnd && Date.parse(b.end) > weekStart),
    [view, weekStart, weekEnd],
  );
  const weekFixed = fixed;
  const todayKey = view ? studyDayKey(view.now) : "";
  const minutes = blocks.reduce((s, b) => s + minutesBetween(b.start, b.end), 0);
  // 주 경계에 걸친 일정은 이번 주 안의 시간만 셈
  const fixedMinutes = weekFixed.reduce((s, f) => s + Math.max(0, (Math.min(Date.parse(f.end), weekEnd) - Math.max(Date.parse(f.start), weekStart)) / 60_000), 0);

  const toggle = (f: FixedEvent) =>
    setSelected((m) => {
      const n = new Map(m);
      if (n.has(f.id)) n.delete(f.id);
      else n.set(f.id, f);
      return n;
    });

  const startEditing = () => {
    setMessage(null);
    setSelected(new Map());
    setEditing(true);
  };
  const cancel = () => {
    setEditing(false);
    setSelected(new Map());
  };
  const confirmRemove = async () => {
    if (selected.size === 0) return;
    setBusy(true);
    setMessage(null);
    try {
      const r = await api<{ removed: number }>("/api/fixed-schedule/remove", { method: "POST", body: { ids: [...selected.keys()] } });
      await loadFixed();
      setEditing(false);
      setSelected(new Map());
      setMessage({ type: "ok", text: `고정 일정 ${r.removed}개를 지웠어요. 지운 시간은 빈 시간이 돼요 — 리플래닝을 누르면 그 시간에 공부를 다시 놓아요` });
      setRemovedPending(r.removed > 0);
    } catch (e) {
      setMessage({ type: "error", text: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  const picked = [...selected.values()].sort((a, b) => a.start.localeCompare(b.start));

  return (
    <div className="page wk-detail">
      <div className="tabs">
        <Link href="/weeks" className="tab" style={{ textDecoration: "none" }}>← 전체 일정</Link>
        <span className="tab on">주차 상세</span>
        <span className="tabs-gap" />
        {view && <ReplanButton view={view} disabled={replanning} onBusyChange={setReplanning} onDone={(v, sum) => afterReplan(v, sum, false)} />}
        <Link href={`/weeks/${addDays(monday, -7)}`} className="btn small ghost-link">‹ 지난 주</Link>
        <Link href={`/weeks/${addDays(monday, 7)}`} className="btn small ghost-link">다음 주 ›</Link>
      </div>

      <div className="row spread" style={{ alignItems: "flex-end", marginBottom: 18 }}>
        <div>
          <span className="label">{formatWeekday(`${monday}T12:00:00+09:00`)} {formatDayKey(monday)} – {formatWeekday(`${sunday}T12:00:00+09:00`)} {formatDayKey(sunday)}</span>
          <h1 className="hero-title">과업 {blocks.length}개 · {formatMinutes(minutes)}</h1>
          <p className="lead">고정 일정 {weekFixed.length}개 · {formatMinutes(fixedMinutes)} (수업 {weekFixed.filter((f) => f.kind === "CLASS").length} · 캘린더 {weekFixed.filter((f) => f.kind === "CALENDAR").length})</p>
        </div>
        <WeekLegend />
      </div>

      <div className="wk-sticky">
      <div className={`wk-toolbar${editing ? " on" : ""}`}>
        {!editing ? (
          <>
            <span className="label">휴강·취소된 약속처럼 이번에만 없는 일정은 지울 수 있어요. 지운 시간은 빈 시간으로 쓰여요.</span>
            <span className="tabs-gap" />
            <button className="sm" disabled={busy || weekFixed.length === 0} onClick={startEditing}>지우기</button>
          </>
        ) : (
          <>
            <span className="wk-toolbar-hint">
              <strong>지우기 모드</strong> · 지울 고정 일정(막대)을 누르세요 · {selected.size}개 골랐어요
            </span>
            <span className="tabs-gap" />
            <button className="ghost small" disabled={busy} onClick={cancel}>취소</button>
            <button className="primary sm" disabled={busy || selected.size === 0} onClick={confirmRemove}>{busy ? "지우는 중…" : `확정 (${selected.size})`}</button>
          </>
        )}
      </div>
      {editing && (
        // 고른 일정 줄은 지우기 모드 내내 자리를 잡아 둠 (고를 때 아래 시간표가 밀리지 않게)
        <ul className="wk-picked">
          {picked.length === 0 && <li className="empty">고른 일정이 여기에 나와요</li>}
          {picked.map((f) => (
            <li key={f.id}>
              <i className={`wk-bar-sample kind-${f.kind}`} />
              <span className="num">{formatDayKey(f.date)} {formatTime(f.start)}–{formatTime(f.end)}</span>
              <span>{f.title}</span>
              <button className="ghost small" onClick={() => toggle(f)} aria-label={`${f.title} 선택 해제`}>×</button>
            </li>
          ))}
        </ul>
      )}
      </div>
      {message && (
        <div className={`notice ${message.type} row spread`}>
          <span>{message.text}</span>
          {removedPending && view && (
            <ReplanButton
              view={view}
              className="primary sm"
              label="지금 리플래닝"
              showMessage={false}
              disabled={busy || replanning}
              onBusyChange={setReplanning}
              onDone={(v, sum) => afterReplan(v, sum, true)}
            />
          )}
        </div>
      )}

      {!view && !message && <p className="muted">불러오는 중…</p>}
      {view && (
        <div className={editing ? "wk-editing" : undefined}>
          <WeekTimeline
            days={days}
            blocks={blocks}
            fixed={weekFixed}
            courses={courses}
            todayKey={todayKey}
            pxPerHour={44}
            linkTasks
            editing={editing}
            selected={new Set(selected.keys())}
            onToggleFixed={toggle}
          />
        </div>
      )}
    </div>
  );
}
