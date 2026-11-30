"use client";
// 리플래닝 버튼 (#213, F09·§4.5): 사용자가 원할 때 스케줄링 로직(코드, LLM 없음)을 다시 돌림 — POST /api/replan
// 캘린더 다시 동기화처럼 누를 때마다 지금 상태(수행률·지운 고정 일정·가용시간)로 남은 계획을 다시 놓고 결과를 알려 줌.
// 홈·전체 일정·주차 상세에 같은 버튼을 둠
import { useState } from "react";
import { api, errorText } from "@/lib/client/api";
import { replanSummary } from "@/lib/client/replan";
import type { ScheduleView } from "@/lib/server/views";

export { replanSummary };

export default function ReplanButton({
  view,
  onDone,
  className = "small",
  showMessage = true,
  label = "리플래닝",
  disabled = false,
  onBusyChange,
}: {
  /** 지금 화면의 일정 (결과 비교용, 없으면 개수만 알림) */
  view?: ScheduleView | null;
  /** 새 일정과 결과 요약 문구 */
  onDone: (v: ScheduleView, summary: string) => void;
  className?: string;
  showMessage?: boolean;
  label?: string;
  /** 같은 화면의 다른 리플래닝이 도는 중이면 잠금 (연달아 눌러 결과 비교가 옛 일정 기준이 되지 않게) */
  disabled?: boolean;
  onBusyChange?: (busy: boolean) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ type: "ok" | "error"; text: string } | null>(null);

  const run = async () => {
    setBusy(true);
    onBusyChange?.(true);
    setMessage(null);
    try {
      const r = await api<{ schedule: ScheduleView }>("/api/replan", { method: "POST" });
      const summary = replanSummary(view ?? null, r.schedule);
      onDone(r.schedule, summary);
      setMessage({ type: "ok", text: summary });
    } catch (e) {
      setMessage({ type: "error", text: errorText(e) });
    } finally {
      setBusy(false);
      onBusyChange?.(false);
    }
  };

  return (
    <span className="replan">
      <button className={className} disabled={busy || disabled} onClick={run} title="지금 상태로 남은 계획을 다시 놓아요 (스케줄러, AI 없음)">
        <ReplanIcon spinning={busy} />
        {busy ? "리플래닝 중…" : label}
      </button>
      {showMessage && message && <span className={`replan-msg ${message.type}`} role="status">{message.text}</span>}
    </span>
  );
}

function ReplanIcon({ spinning }: { spinning: boolean }) {
  return (
    <svg className={spinning ? "spin" : undefined} width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ flex: "none" }}>
      <path d="M13.5 8a5.5 5.5 0 1 1-1.7-3.98" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      <path d="M12.2 1.6v2.8H9.4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
