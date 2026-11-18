"use client";
// S03 전체 과업 (최소 UI). 날짜와 별개로 과목 → 활동 → 블록. 부분 수행과 보류 후보는 동시에 표시될 수 있음 (§4.6)
// TODO(프론트 파트): 디자인, 보류 내역 상세·후보 영향 표시(F10·F11)
import Link from "next/link";
import { useEffect, useState } from "react";
import { api, errorText } from "@/lib/client/api";
import { ACTIVITY_LABEL, courseColor, formatDate, formatDurationWords, formatPercent, formatTime, HOLD_REASON_LABEL, PRIORITY_LABEL, TIER_LABEL } from "@/lib/client/format";
import type { getOverview } from "@/lib/server/planning";

type OverviewData = Awaited<ReturnType<typeof getOverview>>;

export default function Overview() {
  const [data, setData] = useState<OverviewData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<OverviewData>("/api/overview").then(setData).catch((e) => setError(errorText(e)));
  }, []);

  if (error) return <div className="page"><p className="notice error">{error}</p></div>;
  if (!data) return <div className="page"><p className="muted">불러오는 중…</p></div>;

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <div className="eyebrow">S03</div>
          <h1>전체 과업</h1>
          <p className="sub">날짜와 별개로 과목 → 활동 → 블록 순으로 봅니다. 한 블록이 부분 수행이면서 보류 후보일 수 있어, 상태별 개수의 합은 블록 수보다 클 수 있습니다.</p>
        </div>
      </header>
      {data.courses.length === 0 && (
        <div className="card empty">
          <strong>과목이 없습니다</strong>
          <p><Link href="/plan/new">계획 만들기</Link>에서 시작하세요.</p>
        </div>
      )}
      {data.courses.map((c) => {
        const all = c.activities.flatMap((a) => a.tasks);
        const avg = all.length ? all.reduce((sum, t) => sum + t.completion_percent, 0) / all.length : 0;
        return (
          <section key={c.course_id} className="card" style={{ borderTop: `4px solid ${courseColor(c.course_id)}` }}>
            <div className="card-head">
              <div className="course-head">
                <span className="dot" style={{ background: courseColor(c.course_id) }} />
                <h2>{c.name}</h2>
              </div>
              <span className="muted small">시험 {c.exam_date} · 중요도 {PRIORITY_LABEL[c.priority_level]}</span>
            </div>
            <div className="row spread small"><span className="muted">평균 완료율</span><strong>{formatPercent(Math.round(avg * 100) / 100)}</strong></div>
            <div className="bar good" style={{ marginTop: 4 }}><span style={{ width: `${avg}%` }} /></div>
            <div className="counts">
              <span className="badge">블록 {c.counts.tasks}</span>
              <span className="badge done">완료 {c.counts.completed}</span>
              <span className="badge partial">부분 수행 {c.counts.partially_done}</span>
              <span className="badge hold">보류 후보 {c.counts.on_hold}</span>
            </div>
            {c.activities
              .filter((a) => a.tasks.length > 0)
              .map((a) => (
                <div key={a.activity}>
                  <h3><span className={`badge act-${a.activity}`}>{ACTIVITY_LABEL[a.activity]}</span></h3>
                  <ul className="plain">
                    {a.tasks.map((t) => (
                      <li key={t.task_id} className="task-row">
                        <div>
                          <div className="row">
                            <Link href={`/run/${t.task_id}`} className="title">{t.instruction_text ?? t.scope_labels.join(", ")}</Link>
                            <span className="badge">{t.round_no}차</span>
                            <span className="badge">{TIER_LABEL[t.tier]}</span>
                            {t.is_completed && <span className="badge done">완료</span>}
                            {t.is_partially_done && <span className="badge partial">부분 수행</span>}
                            {t.hold && <span className="badge hold">보류 후보: {HOLD_REASON_LABEL[t.hold.reason]}</span>}
                          </div>
                          <div className="muted small">
                            범위 {t.scope_labels.join(", ")} · 실제 학습 {formatDurationWords(t.active_seconds)}
                            {t.next_block_start && <> · 다음 배정 {formatDate(t.next_block_start)} {formatTime(t.next_block_start)}</>}
                            {t.future_block_count > 1 && <> 외 {t.future_block_count - 1}개</>}
                          </div>
                          {t.resume_note && <div className="small">📌 {t.resume_note}</div>}
                        </div>
                        <div>
                          <div className="row spread small"><span className="muted">완료</span><strong>{formatPercent(t.completion_percent)}</strong></div>
                          <div className={`bar${t.is_completed ? " good" : ""}`}><span style={{ width: `${t.completion_percent}%` }} /></div>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
          </section>
        );
      })}
    </div>
  );
}
