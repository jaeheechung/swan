"use client";
// S03 전체 과업 — 디자인: docs/design/stone (07 전체 과업)
// 날짜와 별개로 과목(열) → 활동 → 블록(돌). 오른쪽 열은 보류(지우지 않고 옆에 놓아 둔 돌).
// 부분 수행과 보류 후보는 동시에 표시될 수 있음 (§4.6). 보류 ≠ 삭제
// TODO(프론트 파트): 보류 후보 영향 표시(F10·F11)
import Link from "next/link";
import { useEffect, useState } from "react";
import { api, errorText } from "@/lib/client/api";
import { ACTIVITY_LABEL, formatDate, formatDday, formatPercent, formatTime, HOLD_REASON_LABEL, kstDateKey, TIER_LABEL } from "@/lib/client/format";
import type { getOverview } from "@/lib/server/planning";
import { Stone } from "../stone";
import { useCourseColor } from "../course-colors";

type OverviewData = Awaited<ReturnType<typeof getOverview>>;
type OverviewTask = OverviewData["courses"][number]["activities"][number]["tasks"][number];

const LEGEND: { label: string; fill: number; memo?: boolean; hold?: boolean }[] = [
  { label: "완료", fill: 1 },
  { label: "일부", fill: 0.5 },
  { label: "남음", fill: 0 },
  { label: "메모 있음", fill: 0, memo: true },
  { label: "보류", fill: 0, hold: true },
];

export default function Overview() {
  const courseColor = useCourseColor();
  const [data, setData] = useState<OverviewData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<OverviewData>("/api/overview").then(setData).catch((e) => setError(errorText(e)));
  }, []);

  if (error) return <div className="page"><p className="notice error">{error}</p></div>;
  if (!data) return <div className="page"><p className="muted">불러오는 중…</p></div>;

  const todayKey = kstDateKey(data.now);
  const holds = data.courses.flatMap((c) => c.activities.flatMap((a) => a.tasks.filter((t) => t.hold).map((t) => ({ course: c, task: t }))));

  return (
    <div className="page">
      <div className="legend">
        {LEGEND.map((l) => (
          <span key={l.label} className="legend-item">
            <Stone seed={`legend-${l.label}`} size={14} fill={l.fill} memo={l.memo} hold={l.hold} />
            {l.label}
          </span>
        ))}
      </div>

      {data.courses.length === 0 && (
        <div className="empty">
          <strong>과목이 없어요</strong>
          <p><Link href="/plan/new">계획</Link>에서 시작하세요.</p>
        </div>
      )}

      <div className="tasks-grid" style={{ gridTemplateColumns: `repeat(${Math.max(1, data.courses.length)}, minmax(0, 1fr)) 300px` }}>
        {data.courses.map((c) => {
          const all = c.activities.flatMap((a) => a.tasks);
          const avgRemain = all.length ? all.reduce((sum, t) => sum + (100 - t.completion_percent), 0) / all.length : 0;
          return (
            <section key={c.course_id} className="course-col">
              <div className="course-top">
                <div>
                  <h2 className="course-name"><span className="dot big" style={{ background: courseColor(c.course_id) }} />{c.name}</h2>
                  <span className="label">{c.exam_date.slice(5).replace("-", "월 ")}일 시험 · {formatDday(todayKey, c.exam_date)}</span>
                </div>
                <div className="right">
                  <strong className="course-pct num">{formatPercent(Math.round(avgRemain))}</strong>
                  <span className="label">남은 분량</span>
                </div>
              </div>
              {c.activities
                .filter((a) => a.tasks.length > 0)
                .map((a) => (
                  <div key={a.activity} className="act-group">
                    <div className="act-head">{ACTIVITY_LABEL[a.activity]}</div>
                    <ul className="task-list">
                      {a.tasks.map((t) => <TaskRow key={t.task_id} t={t} color={courseColor(c.course_id)} />)}
                    </ul>
                  </div>
                ))}
              <div className="hair-line" />
              <span className="label num">
                블록 {c.counts.tasks} · 완료 {c.counts.completed} · 일부 {c.counts.partially_done} · 보류 {c.counts.on_hold}
              </span>
            </section>
          );
        })}

        <aside className="hold-col">
          <div className="course-top">
            <div>
              <h2 className="course-name">보류</h2>
              <span className="label">지우지 않고 옆에 놓아 둔 돌</span>
            </div>
            <strong className="course-pct num">{holds.length}</strong>
          </div>
          <ul className="hold-list">
            {holds.map(({ course, task }) => (
              <li key={task.task_id}>
                <Stone seed={task.task_id} size={22} minutes={task.estimated_minutes} fill={task.completion_percent / 100} color={courseColor(course.course_id)} hold />
                <div>
                  <Link href={`/run/${task.task_id}`} className="task-title">{task.instruction_text ?? task.scope_labels.join(", ")}</Link>
                  <span className="label">{course.name} · {ACTIVITY_LABEL[task.activity]} {task.round_no}차</span>
                  <p className="small">{task.hold ? HOLD_REASON_LABEL[task.hold.reason] : ""}</p>
                </div>
              </li>
            ))}
            {holds.length === 0 && <li className="muted small">보류한 돌이 없어요</li>}
          </ul>
          <p className="label">시간이 생기면 다시 계획에 놓여요.<br />보류해도 메모와 기록은 그대로예요.</p>
        </aside>
      </div>
    </div>
  );
}

function TaskRow({ t, color }: { t: OverviewTask; color: string }) {
  const state = t.is_completed ? "완료" : `잔여 ${formatPercent(100 - t.completion_percent)}`;
  return (
    <li className={`task-item${t.is_completed ? " done" : ""}`}>
      <Stone seed={t.task_id} size={22} minutes={t.estimated_minutes} fill={t.completion_percent / 100} color={color} hold={!!t.hold} memo={!!t.resume_note} />
      <div className="task-main">
        <Link href={`/run/${t.task_id}`} className="task-title">
          {t.instruction_text ?? t.scope_labels.join(", ")}
          {t.round_no > 1 && ` · ${t.round_no}차`}
        </Link>
        {t.resume_note && <span className="task-memo">{t.resume_note}</span>}
        <span className="label">
          {t.tier === "EXTRA" && `${TIER_LABEL[t.tier]} · `}
          {t.next_block_start ? `다음 ${formatDate(t.next_block_start)} ${formatTime(t.next_block_start)}` : t.is_completed ? "" : "배정 없음"}
        </span>
      </div>
      <span className="task-state num">{state}</span>
    </li>
  );
}
