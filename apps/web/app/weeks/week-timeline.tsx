"use client";
// 한 주(월~일) 타임라인 (#211, Structured형): 날짜마다 세로 시간축 위 점선 길에 그날 일정을 시각 순으로 놓음
// - 고정 일정(에브리타임 수업·Google 캘린더) → 심플한 막대
// - SWAN 과업 → 돌(Stone: 과목 색, 길이 = 배정 시간, 빗금 = 수행률)
// 학습일 경계는 오전 6시(#179) — 자정 넘은 일정은 전날 칸 아래쪽에 이어서 그림
import { studyDayKey } from "@swan/scheduler/study-day";
import type { Course } from "@swan/contracts";
import Link from "next/link";
import type { ReactNode } from "react";
import { ACTIVITY_LABEL, formatDayKey, formatTime, formatWeekday, minutesBetween } from "@/lib/client/format";
import type { FixedEvent } from "@/lib/shared/fixed-schedule";
import type { ScheduleView } from "@/lib/server/views";
import { Stone } from "../stone";
import { useCourseColor } from "../course-colors";

export type Block = ScheduleView["blocks"][number];

/** 그 학습일 0시(한국)부터 분. 자정 넘은 시각은 1440 이상 */
const minuteOf = (iso: string, day: string) => (Date.parse(iso) - Date.parse(`${day}T00:00:00+09:00`)) / 60_000;
const titleOf = (b: Block) => b.task.instruction_text ?? b.task.scope_labels.join(", ");

/** 구현 가정: 기본 축 8시~24시, 그 밖의 일정이 있으면 늘림 (학습일 6시~다음 날 6시 안) */
export function axisFor(days: string[], blocks: Block[], fixed: FixedEvent[]): [number, number] {
  const set = new Set(days);
  let lo = 8 * 60;
  let hi = 24 * 60;
  for (const r of [...blocks, ...fixed]) {
    const day = studyDayKey(r.start);
    if (!set.has(day)) continue;
    lo = Math.min(lo, minuteOf(r.start, day));
    hi = Math.max(hi, minuteOf(r.end, day));
  }
  return [Math.max(6, Math.floor(lo / 60)), Math.min(30, Math.ceil(hi / 60))];
}

export interface WeekTimelineProps {
  days: string[];
  blocks: Block[];
  fixed: FixedEvent[];
  courses: Course[];
  todayKey: string;
  /** 1시간당 높이(px) */
  pxPerHour: number;
  /** 돌을 수행 화면 링크로 (상세 화면) */
  linkTasks?: boolean;
  /** 고정 일정을 누를 수 있게 (지우기 모드, #212) */
  editing?: boolean;
  selected?: ReadonlySet<string>;
  onToggleFixed?: (e: FixedEvent) => void;
  /** 날짜 머리글 오른쪽에 붙일 것 */
  dayExtra?: (day: string) => ReactNode;
}

export default function WeekTimeline({ days, blocks, fixed, courses, todayKey, pxPerHour, linkTasks, editing, selected, onToggleFixed, dayExtra }: WeekTimelineProps) {
  const courseColor = useCourseColor();
  const [h0, h1] = axisFor(days, blocks, fixed);
  const height = (h1 - h0) * pxPerHour;
  const y = (min: number) => ((min - h0 * 60) / 60) * pxPerHour;
  const hours = Array.from({ length: h1 - h0 + 1 }, (_, i) => h0 + i);
  const step = pxPerHour >= 40 ? 1 : 2;

  return (
    <div className="wk-grid" style={{ ["--wk-h" as string]: `${height}px` }}>
      <div className="wk-hours" aria-hidden="true">
        {hours.filter((h) => h % step === 0).map((h) => (
          <span key={h} className="num" style={{ top: y(h * 60) }}>{h % 24}</span>
        ))}
      </div>
      {days.map((day) => {
        const dayBlocks = blocks.filter((b) => studyDayKey(b.start) === day).sort((a, b) => a.start.localeCompare(b.start));
        // 바로 앞 돌과 같은 과목·활동이 30분 안에 이어지면 이름을 다시 쓰지 않음 (작은 화면에서 글자가 겹치지 않게)
        const repeats = new Set(
          dayBlocks
            .filter((b, i) => {
              const p = dayBlocks[i - 1];
              return !!p && p.task.course_id === b.task.course_id && p.task.activity === b.task.activity && Date.parse(b.start) - Date.parse(p.end) <= 30 * 60_000;
            })
            .map((b) => b.block_id),
        );
        const dayFixed = fixed.filter((f) => studyDayKey(f.start) === day);
        const exams = courses.filter((c) => c.exam_date === day);
        return (
          <div key={day} className={`wk-col${day === todayKey ? " is-today" : ""}${day < todayKey ? " is-past" : ""}`}>
            <div className="wk-head">
              <span className="wk-date">
                <strong>{formatWeekday(`${day}T12:00:00+09:00`)}</strong>
                <span className="num">{day === todayKey ? "오늘" : formatDayKey(day)}</span>
              </span>
              {exams.map((c) => (
                <span key={c.course_id} className="wk-exam"><span className="dot" style={{ background: courseColor(c.course_id) }} />{c.name} 시험</span>
              ))}
              {dayExtra?.(day)}
            </div>
            <div className="wk-track" style={{ height }}>
              {hours.filter((h) => h % step === 0 && h > h0 && h < h1).map((h) => (
                <i key={h} className={`wk-guide${h % 6 === 0 ? " major" : ""}`} style={{ top: y(h * 60) }} />
              ))}
              {dayFixed.map((f) => {
                const top = y(minuteOf(f.start, day));
                const h = Math.max(6, y(minuteOf(f.end, day)) - top);
                const sel = selected?.has(f.id) ?? false;
                const label = `${f.kind === "CLASS" ? "수업" : "일정"} · ${f.title}${f.place ? ` · ${f.place}` : ""} · ${formatTime(f.start)}–${formatTime(f.end)}`;
                const body = (
                  <>
                    <span className="wk-bar" />
                    {h >= 12 && (
                      <span className="wk-label">
                        {f.title}
                        {h >= 30 && <span className="wk-sub num">{formatTime(f.start)}–{formatTime(f.end)}</span>}
                      </span>
                    )}
                  </>
                );
                return editing ? (
                  <button
                    key={f.id}
                    type="button"
                    className={`wk-item wk-fixed kind-${f.kind} editable${sel ? " sel" : ""}`}
                    style={{ top, height: h }}
                    title={`${label} — 눌러서 ${sel ? "선택 해제" : "지울 일정으로 고르기"}`}
                    aria-pressed={sel}
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleFixed?.(f);
                    }}
                  >
                    {body}
                  </button>
                ) : (
                  <span key={f.id} className={`wk-item wk-fixed kind-${f.kind}`} style={{ top, height: h }} title={label}>
                    {body}
                  </span>
                );
              })}
              {dayBlocks.map((b) => {
                const top = y(minuteOf(b.start, day));
                const h = Math.max(8, y(minuteOf(b.end, day)) - top);
                const mins = minutesBetween(b.start, b.end);
                const size = pxPerHour >= 40 ? 13 : 10;
                const stretch = Math.max(1, (h - 2) / (size * 1.6));
                const label = `${b.task.course_name} · ${ACTIVITY_LABEL[b.task.activity]} ${b.task.round_no}차 · ${titleOf(b)} · ${formatTime(b.start)}–${formatTime(b.end)} (${mins}분)`;
                const body = (
                  <>
                    <span className="wk-stone">
                      <Stone seed={b.block_id} size={size} stretch={stretch} fill={(100 - b.task.remaining_percent) / 100} color={courseColor(b.task.course_id)} />
                    </span>
                    {h >= 12 && !(repeats.has(b.block_id) && h < 30) && (
                      <span className="wk-label task">
                        {b.task.course_name} {ACTIVITY_LABEL[b.task.activity]}
                        {h >= 30 && <span className="wk-sub">{titleOf(b)}</span>}
                      </span>
                    )}
                  </>
                );
                return linkTasks && !editing ? (
                  <Link key={b.block_id} href={`/run/${b.task_id}?block=${b.block_id}`} className="wk-item wk-task" style={{ top, height: h }} title={label} onClick={(e) => e.stopPropagation()}>
                    {body}
                  </Link>
                ) : (
                  <span key={b.block_id} className="wk-item wk-task" style={{ top, height: h }} title={label}>
                    {body}
                  </span>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** 범례: 고정 일정(수업·캘린더) 막대와 SWAN 돌 */
export function WeekLegend() {
  return (
    <div className="wk-legend">
      <span className="legend-item"><i className="wk-bar-sample kind-CLASS" />수업 (에브리타임)</span>
      <span className="legend-item"><i className="wk-bar-sample kind-CALENDAR" />캘린더 일정</span>
      <span className="legend-item"><Stone seed="legend" size={10} stretch={1.4} fill={0.4} />SWAN 과업 (빗금 = 한 만큼)</span>
    </div>
  );
}
