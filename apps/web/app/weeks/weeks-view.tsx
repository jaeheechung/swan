"use client";
// 전체 일정 (#211): 주차 하나 = 한 줄(월~일), 아래로 내리면 다음 주차가 이어짐 (이번 주 ~ 마지막 시험 주)
// 일정 = ① 고정 일정(에브리타임 수업 + Google 캘린더) 막대 ② SWAN 과업 돌. 주차를 누르면 주차 상세(/weeks/[월요일])
import { studyDayKey } from "@swan/scheduler/study-day";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { api, errorText } from "@/lib/client/api";
import { formatDayKey, formatMinutes, minutesBetween } from "@/lib/client/format";
import { addDays } from "@/lib/shared/class-schedule";
import { type FixedEvent, planWeeks, studyDayRange, weekDays } from "@/lib/shared/fixed-schedule";
import type { ScheduleView } from "@/lib/server/views";
import { useCourseColors } from "../course-colors";
import WeekTimeline, { WeekLegend } from "./week-timeline";
import ReplanButton from "../replan-button";

export default function WeeksView() {
  const router = useRouter();
  const { courses } = useCourseColors();
  const [view, setView] = useState<ScheduleView | null>(null);
  const [fixed, setFixed] = useState<FixedEvent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [fixedError, setFixedError] = useState<string | null>(null);

  useEffect(() => {
    api<{ schedule: ScheduleView }>("/api/schedule")
      .then((s) => setView(s.schedule))
      .catch((e) => setError(errorText(e)));
  }, []);

  const todayKey = view ? studyDayKey(view.now) : null;
  /** 화면에 그릴 주(월요일들): 이번 학습일이 속한 주 ~ 마지막 시험·마지막 배정 주 */
  const allWeeks = useMemo(() => {
    if (!todayKey || !view) return [];
    const lastBlock = view.blocks.map((b) => studyDayKey(b.start)).sort().at(-1);
    return planWeeks(todayKey, [...courses.map((c) => c.exam_date), lastBlock]);
  }, [todayKey, view, courses]);

  // 고정 일정은 화면이 그릴 주와 같은 학습일 범위로 받음 (서버 기본값과 기준이 어긋나지 않게)
  const rangeFrom = allWeeks[0];
  const rangeTo = allWeeks.length ? addDays(allWeeks.at(-1)!, 6) : undefined;
  useEffect(() => {
    if (!rangeFrom || !rangeTo) return;
    setFixedError(null);
    api<{ items: FixedEvent[] }>(`/api/fixed-schedule?from=${rangeFrom}&to=${rangeTo}`)
      .then((f) => setFixed(f.items))
      .catch((e) => setFixedError(`고정 일정(수업·캘린더)을 불러오지 못했어요: ${errorText(e)}`));
  }, [rangeFrom, rangeTo]);

  const inRange = (start: string, end: string, from: string, to: string) => {
    const [a, b] = studyDayRange(from, to);
    return Date.parse(start) < b && Date.parse(end) > a;
  };
  const weeks = useMemo(() => {
    if (!todayKey || !view) return [];
    // 일요일 밤(학습일 경계 오전 6시 전)처럼 이번 주에 남은 일정이 없으면 다음 주부터 보여 줌
    const first = allWeeks[0];
    if (!first || allWeeks.length < 2) return allWeeks;
    const end = addDays(first, 6);
    const left = (start: string, finish: string) => Date.parse(finish) > Date.parse(view.now) && inRange(start, finish, todayKey, end);
    if (!view.blocks.some((b) => left(b.start, b.end)) && !fixed.some((f) => left(f.start, f.end))) return allWeeks.slice(1);
    return allWeeks;
  }, [todayKey, view, allWeeks, fixed]); // eslint-disable-line react-hooks/exhaustive-deps
  const examsLeft = !!todayKey && courses.some((c) => c.exam_date >= todayKey);

  return (
    <div className="page">
      <div className="tabs">
        <span className="tab on">전체 일정</span>
        <span className="tabs-gap" />
        {view && <ReplanButton view={view} onDone={setView} />}
      </div>
      {error && <p className="notice error">{error}</p>}
      {fixedError && <p className="notice error">{fixedError}</p>}
      {!view && !error && <p className="muted">불러오는 중…</p>}
      {view && todayKey && (
        <>
          <div className="row spread" style={{ alignItems: "flex-end", marginBottom: 26 }}>
            <div>
              <h1 className="hero-title">{examsLeft ? `시험까지 ${weeks.length}주` : `앞으로 ${weeks.length}주`}</h1>
              <p className="lead">한 줄이 한 주예요. 막대는 수업·캘린더처럼 정해진 일정, 돌은 SWAN이 놓은 공부예요. 주차를 누르면 날짜별로 자세히 보고 고정 일정을 지울 수 있어요.</p>
            </div>
            <WeekLegend />
          </div>
          {weeks.map((monday, i) => {
            const days = weekDays(monday);
            const end = addDays(monday, 6);
            const blocks = view.blocks.filter((b) => inRange(b.start, b.end, monday, end));
            const fx = fixed.filter((f) => inRange(f.start, f.end, monday, end));
            const minutes = blocks.reduce((s, b) => s + minutesBetween(b.start, b.end), 0);
            const href = `/weeks/${monday}`;
            return (
              <section key={monday} className={`wk-row${monday === weeks[0] ? " current" : ""}`}>
                <Link href={href} className="wk-row-head">
                  <strong>{i === 0 ? "이번 주" : `${i + 1}주차`}</strong>
                  <span className="num">{formatDayKey(monday)} – {formatDayKey(end)}</span>
                  <span className="label">고정 일정 {fx.length} · 과업 {blocks.length}개 · {formatMinutes(minutes)}</span>
                  <span className="wk-more">자세히 →</span>
                </Link>
                <div className="wk-click" onClick={() => router.push(href)} role="presentation">
                  <WeekTimeline days={days} blocks={blocks} fixed={fx} courses={courses} todayKey={todayKey} pxPerHour={20} />
                </div>
              </section>
            );
          })}
          {view.blocks.length === 0 && (
            <p className="muted small">아직 SWAN이 놓은 공부가 없어요. <Link href="/plan/new">계획</Link>에서 계획을 만들면 여기에 돌이 놓여요.</p>
          )}
        </>
      )}
    </div>
  );
}
