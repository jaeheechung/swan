"use client";
// S02 홈(오늘)·스케줄(전체 기간) — 디자인: docs/design/stone (04 오늘 목록 · 06 전체 기간 · 09 전날 미기록)
// - 오늘: 점선 길 위에 블록마다 돌 하나. 지금 블록은 크게, 빈 시간은 "N시간 비어 있음"
// - 전체 기간: 날마다 돌을 쌓은 기둥, 고른 날의 블록 목록 (추가 블록 요청은 #172로 제거, #174)
// - 지난 배정의 기록이 없으면(UNRECORDED) 위에 하루 정리 패널 (§4.7, 미기록 ≠ 미수행, 자동 0% 없음)
// - 핵심 충돌(F11)이면 두 안 비교·선택 패널 (#102, 시안 08 → core-conflict.tsx)
import { studyDayKey } from "@swan/scheduler/study-day";
import type { Course } from "@swan/contracts";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, ApiError, errorText } from "@/lib/client/api";
import {
  ACTIVITY_LABEL,
  daysBetween,
  formatDateLong,
  formatDayKey,
  formatMinutes,
  formatPercent,
  formatStudyRange,
  formatStudyTime,
  formatWeekday,
  kstDateKey,
  minutesBetween,
  newRequestId,
} from "@/lib/client/format";
import type { ConflictNotice } from "@/lib/client/core-conflict";
import { reviewChoices, toggleAnswer } from "@/lib/client/review-answers";
import { groupStudyDays, nextScheduleChange } from "@/lib/client/study-days";
import type { ScheduleView } from "@/lib/server/views";
import { Stone, stoneBox } from "../stone";
import CoreConflictPanel from "./core-conflict";
import DayEnd from "./day-end";
import { useCourseColor, useCourseColors } from "../course-colors";
import { CalendarSyncButton } from "../calendar-sync";
import ReplanButton from "../replan-button";

type Block = ScheduleView["blocks"][number];

/** 오늘 목록 타임라인: 돌 높이를 배정 시간에 비례시킴 (20분 이하는 동그라미) */
const LINE_SIZE = 30;
const PX_PER_MIN = 2.1;
const lineStretch = (mins: number) => Math.max(1, (mins * PX_PER_MIN) / (LINE_SIZE * 1.6));
/** 블록 길이(분): 돌이 그만큼 길쭉해짐 */
const blockMinutes = (b: Block) => minutesBetween(b.start, b.end);
const needsReview = (b: Block) => b.review_status === "UNRECORDED" && b.task.remaining_percent > 0;
const titleOf = (b: Block) => b.task.instruction_text ?? b.task.scope_labels.join(", ");

/**
 * home: 홈(/) — 오늘 목록과 하루 마무리. period: 스케줄(/schedule) — 전체 기간.
 * 기록 안 한 배정 정리·핵심 충돌 선택은 두 화면 모두 위에 띄움
 */
export default function ScheduleList({ mode }: { mode: "home" | "period" }) {
  const router = useRouter();
  const [view, setView] = useState<ScheduleView | null>(null);
  const [courses, setCourses] = useState<Course[]>([]);
  const [tab, setTab] = useState<"today" | "period" | "dayend">(mode === "home" ? "today" : "period");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // 핵심 충돌 선택 뒤의 안내. 재계획으로 패널이 다시 그려지거나 사라져도 남도록 여기서 들고 있음
  const [conflictNotice, setConflictNotice] = useState<ConflictNotice | null>(null);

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

  // ?tab=dayend → 하루 마무리 (수행 화면에서 오늘 마지막 블록을 기록하고 넘어올 때). 하루 마무리는 홈에 있으므로 스케줄에서 오면 홈으로 보냄
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("tab") !== "dayend") return;
    if (mode === "home") setTab("dayend");
    else router.replace("/?tab=dayend");
  }, [mode, router]);

  useEffect(() => {
    void load("GET");
    api<{ courses: Course[] }>("/api/courses")
      .then((r) => setCourses(r.courses))
      .catch(() => setCourses([]));
  }, [load]);

  // 열린 화면도 날짜와 배정 상태가 바뀌는 시각에 새로 읽는다.
  useEffect(() => {
    if (!view) return;
    const delay = nextScheduleChange(view.now, view.blocks) - Date.parse(view.now);
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const { schedule } = await api<{ schedule: ScheduleView }>("/api/schedule");
        if (active) setView(schedule);
      } catch (e) {
        if (active) setError(errorText(e));
      }
    }, delay);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [view]);

  const pending = useMemo(() => (view?.blocks ?? []).filter(needsReview), [view]);

  return (
    <div className="page">
      <div className="tabs">
        <span className="tab on">{mode === "home" ? (tab === "dayend" ? "하루 마무리" : "오늘") : "전체 기간"}</span>
        <span className="tabs-gap" />
        {/* Google 캘린더 다시 동기화 (#210): 메인 화면(홈)에 둠 */}
        {mode === "home" && <CalendarSyncButton onSynced={setView} returnTo="/" />}
        {/* 리플래닝 (#213): 사용자가 원할 때 스케줄러를 다시 돌림 */}
        <ReplanButton view={view} onDone={setView} />
      </div>
      {error && <p className="notice error">{error}</p>}
      {!view && !error && <p className="muted">불러오는 중…</p>}

      {view && view.blocks.length === 0 && (
        <div className="empty">
          <strong>아직 놓인 돌이 없어요</strong>
          <p>계획을 만들지 않았다면 <Link href="/plan/new">계획</Link>에서 시작하세요.</p>
          <p className="small">예시 데이터를 막 넣었다면 블록은 있지만 아직 배치 전이에요.</p>
          <button className="primary" disabled={busy} onClick={() => load("POST")} style={{ marginTop: 12 }}>지금 배치하기</button>
        </div>
      )}

      {view && pending.length > 0 && <ReviewPanel blocks={pending} todayKey={studyDayKey(view.now)} onDone={setView} />}
      {view?.core_conflict ? (
        <CoreConflictPanel key={view.core_conflict.conflict_id} view={view} courses={courses} notice={conflictNotice} onChange={setView} onNotice={setConflictNotice} />
      ) : (
        // 고른 뒤 충돌이 사라져 패널이 없어도 안내는 남김 (applied:false·409)
        conflictNotice && <p className={`notice ${conflictNotice.kind}`}>{conflictNotice.text}</p>
      )}

      {view && view.blocks.length > 0 && tab === "today" && <TodayLine view={view} onFinish={() => setTab("dayend")} />}
      {view && view.blocks.length > 0 && tab === "dayend" && <DayEnd view={view} courses={courses} onBack={() => setTab("today")} onTomorrow={() => router.push("/schedule")} />}
      {view && view.blocks.length > 0 && tab === "period" && <PeriodView view={view} courses={courses} />}
    </div>
  );
}

/* ───────────── 오늘: 점선 길 위의 돌 (시안 04) ───────────── */
function TodayLine({ view, onFinish }: { view: ScheduleView; onFinish: () => void }) {
  const courseColor = useCourseColor();
  const nowMs = new Date(view.now).getTime();
  const todayKey = studyDayKey(view.now);
  const byDay = groupStudyDays(view.blocks);
  // 오늘 배정이 없으면 가장 가까운 다음 공부일을 보여줌
  const dayKey = byDay.has(todayKey) ? todayKey : ([...byDay.keys()].sort().find((k) => k > todayKey) ?? todayKey);
  const day = byDay.get(dayKey);
  const list = day?.segments ?? [];
  const focusIdx = (() => {
    const running = list.findIndex((b) => new Date(b.start).getTime() <= nowMs && nowMs < new Date(b.end).getTime());
    return running >= 0 ? running : list.findIndex((b) => new Date(b.start).getTime() > nowMs);
  })();
  const total = Math.round(day?.minutes ?? 0);

  return (
    <section className="line">
      <div className="line-head">
        <span className="label">
          {dayKey === todayKey ? "오늘" : "다음 공부일"} · {formatDateLong(dayKey)} 학습일 · {list.length}개 · {formatMinutes(total)}
          <br />오전 6시부터 다음 날 오전 6시까지
        </span>
      </div>
      <ol className="line-list">
        {list.map(({ block: b, start, end }, i) => {
          const isFocus = i === focusIdx;
          const done = b.task.remaining_percent === 0;
          const mins = minutesBetween(start, end);
          const next = list[i + 1];
          const gap = next ? minutesBetween(end, next.start) : 0;
          const stretch = lineStretch(mins);
          const box = stoneBox(LINE_SIZE, { stretch });
          return (
            <li key={b.block_id} className={`line-item${isFocus ? " focus" : ""}${done ? " done" : ""}`} style={{ minHeight: box.height + 18 }}>
              {/* 시작 시각은 돌 위 끝, 끝 시각은 돌 아래 끝에 맞춤 */}
              <span className="line-time num" style={{ height: box.height }}>
                <span style={{ top: box.top }}>{formatStudyTime(start, dayKey)}</span>
                {mins > 20 && <span className="end" style={{ top: box.bottom }}>{formatStudyTime(end, dayKey)}</span>}
              </span>
              <span className="line-stone">
                <Stone
                  seed={b.block_id}
                  size={LINE_SIZE}
                  stretch={stretch}
                  fill={(100 - b.task.remaining_percent) / 100}
                  color={courseColor(b.task.course_id)}
                  focus={isFocus}
                  memo={!!b.task.resume_note}
                  unrecorded={needsReview(b)}
                />
              </span>
              <div className="line-body">
                <div className="row" style={{ gap: 18 }}>
                  <Link href={`/run/${b.task_id}?block=${b.block_id}`} className="line-title">{titleOf(b)}</Link>
                  {isFocus && <Link href={`/run/${b.task_id}?block=${b.block_id}`} className="btn sm">열기</Link>}
                </div>
                <div className="line-meta">
                  <span>{b.task.course_name} · {ACTIVITY_LABEL[b.task.activity]} {b.task.round_no}차 · {mins}분{studyDayKey(b.start) < dayKey && " · 전날부터 이어짐"}</span>
                  {done ? (
                    <span>완료</span>
                  ) : needsReview(b) ? (
                    <span className="warn-text"><i className="storm-dot" />기록 필요</span>
                  ) : b.task.remaining_percent < 100 ? (
                    <span className="mini">
                      <span className="mini-bar"><span style={{ width: `${100 - b.task.remaining_percent}%` }} /></span>
                      잔여 {formatPercent(b.task.remaining_percent)}{isFocus && " · 진행 중"}
                    </span>
                  ) : null}
                </div>
                {b.task.resume_note && <div className="line-memo">{b.task.resume_note}</div>}
                {gap >= 60 && <div className="line-gap">{formatMinutes(gap)} 비어 있음</div>}
              </div>
            </li>
          );
        })}
      </ol>
      {dayKey === todayKey && (
        <div className="row" style={{ justifyContent: "flex-end", marginTop: 12 }}>
          <button onClick={onFinish}>오늘 마무리하기</button>
        </div>
      )}
      {view.holds.length > 0 && (
        <p className="muted small" style={{ marginTop: 28 }}>
          시간 안에 넣지 못해 옆에 놓아 둔 돌이 {view.holds.length}개 있어요. <Link href="/tasks">보류 보기 →</Link>
        </p>
      )}
    </section>
  );
}

/* ───────────── 전체 기간: 날마다 쌓은 돌 (시안 06) ───────────── */
function PeriodView({ view, courses }: { view: ScheduleView; courses: Course[] }) {
  const { examTime } = useCourseColors();
  const courseColor = useCourseColor();
  const todayKey = studyDayKey(view.now);
  const nowMs = new Date(view.now).getTime();
  const byDay = groupStudyDays(view.blocks);
  // 시험일까지 보이도록 과목 시험일도 범위에 넣음
  const keys = [...byDay.keys(), todayKey, ...courses.map((c) => c.exam_date).filter((d) => d >= todayKey)].sort();
  // 구현 가정: 2주(14일)만 보여줌 — 지난 날은 3일까지, 나머지는 오늘부터 앞으로
  const threeDaysAgo = new Date(Date.parse(`${todayKey}T00:00:00Z`) - 3 * 86_400_000).toISOString().slice(0, 10);
  const first = keys[0]! > threeDaysAgo ? keys[0]! : threeDaysAgo;
  const last = keys.at(-1)!;
  const span = Math.max(0, Math.min(daysBetween(first, last), 13));
  const days = Array.from({ length: span + 1 }, (_, i) => {
    const d = new Date(Date.parse(`${first}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10);
    return d;
  });
  const [selected, setSelected] = useState(() => days.find((d) => d > todayKey && byDay.has(d)) ?? todayKey);
  const future = view.blocks.filter((b) => new Date(b.end).getTime() > nowMs);
  const futureMin = future.reduce((s, b) => s + minutesBetween(b.start, b.end), 0);
  const sel = byDay.get(selected);

  return (
    <section className="period">
      <div className="period-main">
        <p className="muted small">쌓인 돌은 지나간 날이에요. 빗금이 없는 돌은 아직 비어 있는 계획이고, 공부한 만큼 빗금으로 채워져요.</p>
        <div className="columns">
          {days.map((d) => {
            const blocks = byDay.get(d)?.segments ?? [];
            const past = d < todayKey;
            const exams = courses.filter((c) => c.exam_date === d);
            return (
              <button key={d} className={`col${d === selected ? " sel" : ""}${d === todayKey ? " today" : ""}`} onClick={() => setSelected(d)}>
                {exams.map((c) => (
                  <span key={c.course_id} className="exam-line"><span className="exam-label">{c.name} 시험{examTime(c.course_id) && <span className="num"> {examTime(c.course_id)}</span>}</span></span>
                ))}
                <span className={`col-stones${past ? " stacked" : ""}`}>
                  {blocks.map(({ block: b }) => (
                    <Stone
                      key={b.block_id}
                      seed={b.block_id}
                      size={20}
                      minutes={blockMinutes(b)}
                      lie
                      fill={(100 - b.task.remaining_percent) / 100}
                      color={courseColor(b.task.course_id)}
                      unrecorded={needsReview(b)}
                    />
                  ))}
                </span>
                <span className="col-date num">{formatDayKey(d)}</span>
                <span className="col-wd">{d === todayKey ? "오늘" : formatWeekday(`${d}T12:00:00+09:00`)}</span>
              </button>
            );
          })}
        </div>
        <div className="stats-row">
          <div><span className="label">남은 블록</span><strong className="num">{future.length}</strong></div>
          <div><span className="label">남은 시간</span><strong className="num">{formatMinutes(futureMin)}</strong></div>
          <div><span className="label">보류</span><strong className="num">{view.holds.length}</strong></div>
          {view.holds.length > 0 && <Link href="/tasks" className="small">보류 보기 →</Link>}
        </div>
      </div>

      <aside className="period-side">
        <span className="label">{formatDateLong(selected)} 학습일</span>
        <h2 className="side-title">블록 {sel?.segments.length ?? 0}개 · {formatMinutes(Math.round(sel?.minutes ?? 0))}</h2>
        <ul className="side-list">
          {sel?.segments.map(({ block: b, start, end }) => (
            <li key={b.block_id}>
              <span className="num side-time">{formatStudyRange(start, end, selected)}</span>
              <span className="dot" style={{ background: courseColor(b.task.course_id) }} />
              <div>
                <Link href={`/run/${b.task_id}?block=${b.block_id}`} className="side-name">{titleOf(b)}</Link>
                <div className="label">
                  {b.task.course_name} · {ACTIVITY_LABEL[b.task.activity]} {b.task.round_no}차 · {minutesBetween(start, end)}분{studyDayKey(b.start) < selected && " · 전날부터 이어짐"}
                  {b.task.remaining_percent > 0 && b.task.remaining_percent < 100 && ` · 잔여 ${formatPercent(b.task.remaining_percent)}`}
                </div>
              </div>
            </li>
          ))}
          {!sel && <li className="muted small">이날은 놓인 돌이 없어요</li>}
        </ul>
        <div className="hair-line" />
        <p className="label">새 과업 추가 요청은 없어졌어요. 일정이 바뀌면 위의 리플래닝으로 남은 계획을 다시 놓아요.</p>
      </aside>
    </section>
  );
}

/* ───────────── 하루 정리: 기록하지 않은 돌 (시안 09) ───────────── */
const PRESETS = [0, 25, 50, 75, 100];

function ReviewPanel({ blocks, todayKey, onDone }: { blocks: Block[]; todayKey: string; onDone: (v: ScheduleView) => void }) {
  const courseColor = useCourseColor();
  const [answers, setAnswers] = useState<Record<string, { percent: number | null; note: string }>>({});
  const [requestId, setRequestId] = useState(newRequestId);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // 핵심 충돌 선택 뒤의 안내. 재계획으로 패널이 다시 그려지거나 사라져도 남도록 여기서 들고 있음
  const [conflictNotice, setConflictNotice] = useState<ConflictNotice | null>(null);
  const shown = blocks.slice(0, 5);
  const ready = shown.filter((b) => answers[b.block_id]?.percent != null);
  // 같은 과업의 나뉜 배정: 앞에서 100%면 뒤 배정은 답할 수 없고, 뒤에 답이 있으면 앞은 100% 불가 (#273, 서버 TASK_COMPLETED 거부 예방)
  const choices = reviewChoices(
    shown,
    Object.fromEntries(Object.entries(answers).map(([id, a]) => [id, a.percent])),
  );

  const set = (id: string, patch: Partial<{ percent: number | null; note: string }>) =>
    setAnswers((a) => ({ ...a, [id]: { percent: a[id]?.percent ?? null, note: a[id]?.note ?? "", ...patch } }));

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ schedule: ScheduleView }>("/api/review", {
        method: "POST",
        body: {
          request_id: requestId,
          items: ready.map((b) => ({ block_id: b.block_id, progress_percent: answers[b.block_id]!.percent!, note: answers[b.block_id]!.note.trim() || null })),
        },
      });
      setAnswers({});
      setRequestId(newRequestId());
      onDone(r.schedule);
    } catch (e) {
      // 거부된 배정(issues[].block_id)이 패널에 있으면 어느 돌 때문인지 이름으로 알려 줌 (요청 전체가 저장되지 않음)
      const id = e instanceof ApiError && Array.isArray(e.issues) ? (e.issues[0] as { block_id?: string } | undefined)?.block_id : undefined;
      const which = shown.find((b) => b.block_id === id);
      setError(which ? `${titleOf(which)}: ${e instanceof Error ? e.message : String(e)} (아무것도 저장되지 않았어요)` : errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="review">
      <span className="label">지난 배정 · 기록이 없어요</span>
      <h1 className="review-title">기록하지 않은 돌이 {blocks.length === 1 ? "하나" : `${blocks.length}개`} 있어요</h1>
      <p className="lead">기록이 없다고 안 한 걸로 치지 않아요. 얼마나 했는지 알려 주면 남은 계획에 맞춰 놓을게요.</p>
      {error && <p className="notice error">{error}</p>}
      {shown.map((b) => {
        const a = answers[b.block_id];
        const day = studyDayKey(b.start);
        const choice = choices[b.block_id];
        return (
          <div key={b.block_id} className="review-item">
            <Stone seed={b.block_id} size={28} minutes={blockMinutes(b)} fill={(100 - b.task.remaining_percent) / 100} color={courseColor(b.task.course_id)} unrecorded />
            <div className="review-body">
              <span className="label num">
                {day === todayKey ? "오늘" : formatDayKey(day)} 학습일 · {formatStudyRange(b.start, b.end, day)} · {b.task.course_name} · {ACTIVITY_LABEL[b.task.activity]} {b.task.round_no}차
              </span>
              <div className="review-name">{titleOf(b)}</div>
              <span className="label">
                {choice?.locked
                  ? "앞 배정에서 이 과업을 다 했다고 골랐어요 · 따로 답하지 않아도 돼요"
                  : `지금 잔여 ${formatPercent(b.task.remaining_percent)} · 얼마나 했나요?`}
              </span>
              <div className="pills">
                {PRESETS.map((p) => (
                  <button
                    key={p}
                    className={`pill${a?.percent === p ? " on" : ""}`}
                    aria-pressed={a?.percent === p}
                    disabled={choice?.locked || (p === 100 && choice?.noFull)}
                    title={p === 100 && choice?.noFull ? "뒤 배정에 답을 골랐어요. 다 했다면 마지막 배정에서 100%를 고르세요" : undefined}
                    onClick={() => set(b.block_id, { percent: toggleAnswer(a?.percent, p) })}
                  >
                    {p === 0 ? "못 했어요 0%" : p === 100 ? "다 했어요 100%" : `${p}%`}
                  </button>
                ))}
              </div>
              {a?.percent != null && a.percent < 100 && (
                <input className="underline-input" value={a.note} onChange={(e) => set(b.block_id, { note: e.target.value })} placeholder="메모 · 다음에 이어서 (선택)" />
              )}
            </div>
          </div>
        );
      })}
      <div className="row" style={{ marginTop: 18, gap: 12 }}>
        <button className="primary" disabled={busy || ready.length === 0} onClick={submit}>기록하고 다시 맞추기</button>
        <span className="label">답한 돌만 기록해요. 나머지는 잔여 그대로 남아요.{blocks.length > shown.length && ` (${blocks.length - shown.length}개 더 있음)`}</span>
      </div>
    </section>
  );
}

