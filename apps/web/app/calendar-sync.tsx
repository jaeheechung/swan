"use client";
// Google 캘린더 연동 (#210) — 홈의 '캘린더 다시 동기화' 버튼(compact)과 계획 만들기 1단계의 연결 패널(panel)
// 연결: /api/calendar/google/connect?return=… (Google 동의 화면 → 콜백 → ?calendar=connected|error|not_configured 로 돌아옴)
// 다시 동기화: POST /api/calendar/google/sync → 일정이 있는 시간대는 비우고 재계획한 일정이 옴
// 구현 가정: 서버에 OAuth 클라이언트가 없으면(configured: false) 버튼은 비활성 + "설정 필요"
import { useCallback, useEffect, useState } from "react";
import { api, errorText } from "@/lib/client/api";
import { formatDayKey, formatTime, kstDateKey } from "@/lib/client/format";
import type { ScheduleView } from "@/lib/server/views";

export interface GoogleCalendarStatus {
  configured: boolean;
  connected: boolean;
  email: string | null;
  connected_at: string | null;
  last_synced_at: string | null;
  event_count: number;
}

const RETURN_MESSAGES: Record<string, { type: "ok" | "error"; text: string }> = {
  connected: { type: "ok", text: "Google 캘린더를 연결하고 일정을 불러왔어요. 일정이 있는 시간에는 공부를 놓지 않아요" },
  not_configured: { type: "error", text: "Google 캘린더 연동이 아직 설정되지 않았어요 (관리자: GOOGLE_CLIENT_ID·GOOGLE_CLIENT_SECRET·GOOGLE_TOKEN_KEY)" },
  error: { type: "error", text: "Google 캘린더를 연결하지 못했어요. 다시 시도해 주세요" },
};

const syncedText = (iso: string | null) => (iso ? `${formatDayKey(kstDateKey(iso))} ${formatTime(iso)} 동기화` : "아직 동기화 전");

function useGoogleCalendar(onSynced?: (s: ScheduleView) => void) {
  const [status, setStatus] = useState<GoogleCalendarStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ type: "ok" | "error"; text: string } | null>(null);

  const load = useCallback(() => {
    api<GoogleCalendarStatus>("/api/calendar/google")
      .then(setStatus)
      .catch(() => setStatus(null));
  }, []);

  useEffect(() => {
    load();
    // 연결 흐름에서 돌아왔으면 결과를 한 번 알리고 주소에서 지움
    const params = new URLSearchParams(window.location.search);
    const back = params.get("calendar");
    if (back && RETURN_MESSAGES[back]) {
      // 연결은 됐는데 첫 동기화만 실패한 경우 (?calendar=connected&sync=failed)
      setMessage(
        back === "connected" && params.get("sync") === "failed"
          ? { type: "error", text: "Google 캘린더는 연결됐지만 일정을 아직 읽지 못했어요. 잠시 뒤 '캘린더 다시 동기화'를 눌러 주세요" }
          : RETURN_MESSAGES[back]!,
      );
      params.delete("calendar");
      params.delete("sync");
      params.delete("reason");
      const q = params.toString();
      window.history.replaceState(null, "", `${window.location.pathname}${q ? `?${q}` : ""}`);
    }
  }, [load]);

  const sync = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const r = await api<{ status: GoogleCalendarStatus; schedule: ScheduleView }>("/api/calendar/google/sync", { method: "POST" });
      setStatus(r.status);
      onSynced?.(r.schedule);
      setMessage({ type: "ok", text: `캘린더 일정 ${r.status.event_count}개를 다시 읽고 계획을 맞췄어요` });
    } catch (e) {
      setMessage({ type: "error", text: errorText(e) });
      load();
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    if (!confirm("Google 캘린더 연결을 해제하고 불러온 일정을 지울까요?")) return;
    setBusy(true);
    setMessage(null);
    try {
      const r = await api<{ schedule: ScheduleView }>("/api/calendar/google", { method: "DELETE" });
      onSynced?.(r.schedule);
      setMessage({ type: "ok", text: "Google 캘린더 연결을 해제했어요" });
      load();
    } catch (e) {
      setMessage({ type: "error", text: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  return { status, busy, message, sync, disconnect };
}

const connectHref = (back: string) => `/api/calendar/google/connect?return=${encodeURIComponent(back)}`;

/** 홈 머리줄의 작은 버튼: 연결돼 있으면 '캘린더 다시 동기화', 아니면 '캘린더 연결' (설정이 없으면 비활성) */
export function CalendarSyncButton({ onSynced, returnTo = "/" }: { onSynced?: (s: ScheduleView) => void; returnTo?: string }) {
  const { status, busy, message, sync } = useGoogleCalendar(onSynced);
  const connected = status?.connected ?? false;
  const configured = status?.configured ?? false;
  return (
    <span className="cal-sync">
      {connected || !configured ? (
        <button
          className="small"
          disabled={busy || !connected}
          onClick={sync}
          title={!configured ? "Google 캘린더 연동 설정이 필요해요" : status?.email ? `${status.email} · ${syncedText(status.last_synced_at)}` : undefined}
        >
          <CalendarIcon />
          {busy ? "동기화 중…" : "캘린더 다시 동기화"}
        </button>
      ) : (
        <a className="btn small" href={connectHref(returnTo)}>
          <CalendarIcon />
          Google 캘린더 연결
        </a>
      )}
      {message ? (
        <span className={`cal-msg ${message.type}`}>{message.text}</span>
      ) : (
        <span className="cal-msg">{!configured ? "캘린더 미연동" : connected ? syncedText(status?.last_synced_at ?? null) : ""}</span>
      )}
    </span>
  );
}

/** 계획 만들기 1단계의 연결 패널 */
export function CalendarPanel({ returnTo = "/plan/new", onSynced }: { returnTo?: string; onSynced?: (s: ScheduleView) => void }) {
  const { status, busy, message, sync, disconnect } = useGoogleCalendar(onSynced);
  return (
    <div className="timetable">
      <span className="label">Google 캘린더</span>
      <div className="cal-panel">
        {status?.connected ? (
          <>
            <span className="cal-account">
              <CalendarIcon />
              <span>
                <strong>{status.email ?? "연결됨"}</strong>
                <span className="label"> · 일정 {status.event_count}개 · {syncedText(status.last_synced_at)}</span>
              </span>
            </span>
            <span className="row" style={{ gap: 4 }}>
              <button type="button" className="sm" disabled={busy} onClick={sync}>{busy ? "동기화 중…" : "다시 동기화"}</button>
              <button type="button" className="ghost small" disabled={busy} onClick={disconnect}>연결 해제</button>
            </span>
          </>
        ) : status?.configured ? (
          <>
            <span className="label">캘린더 일정이 있는 시간에는 공부를 놓지 않아요. 읽기 전용으로 연결해요.</span>
            <a className="btn sm" href={connectHref(returnTo)}><CalendarIcon />Google 캘린더 연결</a>
          </>
        ) : (
          <>
            <span className="label">연동 설정이 필요해요 (GOOGLE_CLIENT_ID · GOOGLE_CLIENT_SECRET). 지금은 수업·직접 칠한 시간으로 계획해요.</span>
            <button type="button" className="sm" disabled><CalendarIcon />Google 캘린더 연결</button>
          </>
        )}
      </div>
      {message && <p className={`notice ${message.type}`} style={{ marginTop: 10 }}>{message.text}</p>}
    </div>
  );
}

/** 선화 달력 아이콘 (돌탑 선화 디자인의 짙은 갈색 선) */
function CalendarIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ flex: "none" }}>
      <rect x="1.8" y="3" width="12.4" height="11" rx="2.6" stroke="currentColor" strokeWidth="1.5" />
      <path d="M1.8 6.6h12.4M5.2 1.6v2.6M10.8 1.6v2.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}
