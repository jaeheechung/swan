"use client";
// F11 핵심 충돌 — 두 안 비교·선택 (#102). 디자인: docs/design/stone (08 시간 부족 선택)
// 스케줄러가 중요도·시험일·회차·활동이 같은 핵심 과업 둘 중 하나만 넣을 수 있다고 알려 주면(#101) 두 안을 나란히 보여 주고 고르게 함.
// 비교·선택만 함: 배정·보류 계산은 서버(scheduler) 결과 그대로. 보류된 쪽은 지우지 않음 (보류 ≠ 삭제).
import type { Course } from "@swan/contracts";
import { useState } from "react";
import { type ConflictNotice, type ConflictOption as Option, appliedOptionIndex, optionStones, submitConflictChoice } from "@/lib/client/core-conflict";
import { ACTIVITY_LABEL, formatDayKey, formatMinutes, minutesBetween } from "@/lib/client/format";
import type { ScheduleView, TaskSummary } from "@/lib/server/views";
import { useCourseColor } from "../course-colors";
import { Stone } from "../stone";

const LETTER = ["A", "B"] as const;

const scopeOf = (t: TaskSummary | null) => (t && t.scope_labels.length > 0 ? t.scope_labels.join(", ") : null);
/** "배리어 옵션 학습 1차" (범위가 없으면 과목 이름) */
const taskName = (t: TaskSummary | null) => (t ? `${scopeOf(t) ?? t.course_name} ${ACTIVITY_LABEL[t.activity]} ${t.round_no}차` : "알 수 없는 과업");
/** "금융공학 · 배리어 옵션 학습 1차" */
const fullName = (t: TaskSummary | null) => (t ? `${t.course_name} · ${taskName(t)}` : taskName(t));

/**
 * notice·onNotice: 고른 뒤의 안내는 ScheduleList가 들고 있음. 이 패널은 conflict_id로 다시 그려지고
 * applied:false·409면 충돌이 바뀌거나 사라지므로, 패널 안 상태로 두면 안내가 함께 사라짐
 */
export default function CoreConflictPanel({
  view,
  courses,
  notice,
  onChange,
  onNotice,
}: {
  view: ScheduleView;
  courses: Course[];
  notice: ConflictNotice | null;
  onChange: (v: ScheduleView) => void;
  onNotice: (n: ConflictNotice | null) => void;
}) {
  const conflict = view.core_conflict!;
  const [optA, optB] = conflict.options as [Option, Option];
  const [busy, setBusy] = useState<string | null>(null);
  // 이미 고른 충돌은 한 줄로 접어 두고, 원하면 다시 펼쳐 바꿀 수 있음
  const [open, setOpen] = useState(false);

  // 지금 놓인 안: 고른 게 있으면 그 과업을 남기는 안, 없으면 기본안(options[0])
  const appliedIdx = appliedOptionIndex(conflict);
  const decided = conflict.chosen_task_id !== null;
  // 구현 가정: 두 과업은 시험일이 같음(스케줄러 동률 조건). 그 시험일 전까지의 돌만 비교 상자에 셈 — 과목 정보가 없으면 전체
  const keepCourse = courses.find((c) => c.course_id === optA.task?.course_id);
  const examDate = keepCourse?.exam_date ?? null;

  const choose = async (o: Option) => {
    setBusy(o.keep_task_id);
    onNotice(null);
    const r = await submitConflictChoice(conflict, o.keep_task_id);
    setBusy(null);
    if (r.schedule) {
      setOpen(false);
      onChange(r.schedule);
    }
    onNotice(r.notice);
  };

  const applied = conflict.options[appliedIdx]!;
  if (decided && !open) {
    return (
      <section className="conflict folded">
        {notice && <p className={`notice ${notice.kind}`}>{notice.text}</p>}
        <div className="row" style={{ gap: 12 }}>
          <span className="label">시간 부족 선택</span>
          <span>
            <strong>{LETTER[appliedIdx]}안</strong> — {taskName(applied.held_task)}를 보류하고 {taskName(applied.task)}를 남겼어요.
          </span>
          <button className="ghost sm" onClick={() => setOpen(true)}>두 안 다시 보기</button>
        </div>
      </section>
    );
  }

  return (
    <section className="conflict">
      <span className="label">시간 부족 · 하나만 넣을 수 있어요</span>
      <h1 className="review-title">둘 중 어느 쪽을 먼저 할까요?</h1>
      <p className="lead">
        {fullName(optA.task)}와 {fullName(optB.task)}는 중요도·시험일·활동·회차가 같아서, 시간이 모자랄 때 어느 쪽을 남길지 정해 줘야 해요.
        {!decided && ` 고르기 전까지는 ${LETTER[appliedIdx]}안대로 놓여 있어요.`}
      </p>
      <p className="label">둘 다 지킬 수 있는 안이에요. 선행 학습을 건너뛰는 안은 보여 주지 않아요.</p>
      {notice && <p className={`notice ${notice.kind}`} style={{ marginTop: 14 }}>{notice.text}</p>}

      <div className="conflict-grid">
        {conflict.options.map((o, i) => (
          <OptionCard
            key={o.keep_task_id}
            option={o}
            letter={LETTER[i]!}
            applied={i === appliedIdx}
            decided={decided}
            tasks={conflict.tasks}
            examDate={examDate}
            busy={busy}
            onChoose={() => choose(o)}
          />
        ))}
      </div>
      <div className="row" style={{ marginTop: 18, gap: 12 }}>
        <span className="label">보류는 삭제가 아니에요. 남은 분량·메모는 그대로 두고, 시간이 생기면 다시 놓아요.</span>
        {decided && <button className="ghost sm" onClick={() => setOpen(false)}>접기</button>}
      </div>
    </section>
  );
}

function OptionCard({
  option,
  letter,
  applied,
  decided,
  tasks,
  examDate,
  busy,
  onChoose,
}: {
  option: Option;
  letter: string;
  applied: boolean;
  decided: boolean;
  tasks: Record<string, TaskSummary>;
  examDate: string | null;
  busy: string | null;
  onChoose: () => void;
}) {
  const courseColor = useCourseColor();
  // 시험일 한국 시각 0시(스케줄러 마감과 같은 기준) 전까지 놓이는 돌
  const { before, minutes, groups } = optionStones(option, tasks, examDate);
  const keptBlocks = option.blocks.filter((b) => b.task_id === option.keep_task_id);
  const keptMin = keptBlocks.reduce((s, b) => s + minutesBetween(b.start, b.end), 0);
  const held = option.held_task;
  const heldMin = held?.estimated_minutes != null ? Math.round((held.estimated_minutes * held.remaining_percent) / 100) : null;

  return (
    <div className={`conflict-card${applied ? " applied" : ""}`}>
      <span className="label">
        {letter}안{applied && (decided ? " · 지금 적용됨" : " · 기본으로 놓인 안")}
      </span>
      <h2 className="conflict-title">{taskName(held)}를 보류</h2>

      <span className="label">
        {examDate ? `${formatDayKey(examDate)} 시험 전` : "앞으로"} {formatMinutes(minutes)} 안에 들어가는 돌 {before.length}개
      </span>
      <div className="conflict-box">
        {groups.map((g) => (
          <div key={g.a} className="conflict-group">
            <div className="conflict-stones">
              {g.blocks.map((b, j) => {
                const t = tasks[b.task_id]!;
                return (
                  <Stone
                    key={`${b.task_id}-${b.split_index}-${j}`}
                    seed={`${b.task_id}-${b.split_index}`}
                    size={15}
                    minutes={minutesBetween(b.start, b.end)}
                    lie
                    fill={0}
                    color={courseColor(t.course_id)}
                  />
                );
              })}
            </div>
            <span className="label">{ACTIVITY_LABEL[g.a]} {g.blocks.length}</span>
          </div>
        ))}
        {groups.length === 0 && <span className="label">시험 전에 놓이는 돌이 없어요</span>}
      </div>

      <div className="conflict-hold">
        <span className="conflict-hold-title">밖으로 빼서 보류</span>
        {held && <Stone seed={`hold-${held.task_id}`} size={14} fill={0} color={courseColor(held.course_id)} hold />}
        <span className="label">{fullName(held)}{heldMin != null && ` · ${formatMinutes(heldMin)}`}</span>
      </div>

      <dl className="conflict-rows">
        <div><dt>남기는 과업</dt><dd>{fullName(option.task)}{keptBlocks.length > 0 && ` · 돌 ${keptBlocks.length}개 · ${formatMinutes(keptMin)}`}</dd></div>
        <div><dt>보류</dt><dd>{fullName(held)}{heldMin != null && ` · ${formatMinutes(heldMin)}`}</dd></div>
        {/* 구현 가정: '영향'은 보류되는 쪽이 시험 전에 이번 회차를 못 한다는 뜻으로 씀 — 다음 회차 영향은 스케줄러가 알려 주지 않음 */}
        <div><dt>영향</dt><dd>{held ? `시험 전에 ${scopeOf(held) ?? held.course_name}의 ${ACTIVITY_LABEL[held.activity]} ${held.round_no}차를 못 해요` : "—"}</dd></div>
      </dl>

      <button className={applied ? "primary wide" : "wide"} disabled={busy !== null || (decided && applied)} onClick={onChoose}>
        {busy === option.keep_task_id ? "다시 맞추는 중…" : decided && applied ? "지금 이 안이에요" : `${letter}안으로 하기`}
      </button>
    </div>
  );
}
