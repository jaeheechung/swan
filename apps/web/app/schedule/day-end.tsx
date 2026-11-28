"use client";
// 하루 마무리 — 디자인: docs/design/stone (10 쌓는 중 · 11b 산길)
// 오늘의 돌이 떨어져 탑으로 쌓이고(애니메이션), 지난 날의 탑과 함께 시험(정상)으로 가는 산길 위에 놓임.
// 표시만 함: 수행률·잔여율은 바꾸지 않음. 기록 안 한 배정은 '기록 필요'로 따로 셈 (미기록 ≠ 미수행)
import { studyDayKey } from "@swan/scheduler/study-day";
import type { Course } from "@swan/contracts";
import { daysBetween, formatDateLong, formatDayKey, kstDateKey } from "@/lib/client/format";
import { groupStudyDays } from "@/lib/client/study-days";
import type { ScheduleView } from "@/lib/server/views";
import { useCourseColor } from "../course-colors";
import { GRAIN_L, Sprout, StoneG } from "../stone";

type Block = ScheduleView["blocks"][number];
type State = "done" | "partial" | "zero" | "unrecorded" | "upcoming";

/** 배정 하나의 오늘 상태 */
function stateOf(b: Block): State {
  if (b.review_status === "CONFIRMED_ZERO") return "zero";
  if (b.task.remaining_percent === 0) return "done";
  if (b.review_status === "RECORDED") return "partial";
  if (b.review_status === "UNRECORDED") return "unrecorded";
  return "upcoming";
}

// 산 능선 (viewBox 1200×560 기준)
const RIDGE: [number, number][] = [[0, 520], [200, 492], [400, 440], [580, 372], [740, 296], [880, 214], [960, 182], [1040, 220], [1200, 320]];
const ridgeY = (x: number) => {
  for (let i = 0; i < RIDGE.length - 1; i++) {
    const [x0, y0] = RIDGE[i]!;
    const [x1, y1] = RIDGE[i + 1]!;
    if (x <= x1) return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
  }
  return RIDGE.at(-1)![1];
};
const base = (x: number) => ridgeY(x) + 18;
const SUMMIT = 960;

export default function DayEnd({ view, courses, onBack, onTomorrow }: { view: ScheduleView; courses: Course[]; onBack: () => void; onTomorrow: () => void }) {
  const courseColor = useCourseColor();
  const todayKey = studyDayKey(view.now);
  const calendarDate = kstDateKey(view.now);
  const byDay = groupStudyDays(view.blocks);
  const todayAll = byDay.get(todayKey)?.starts ?? [];
  // 아직 시작 전인 배정은 탑에 올리지 않음 (쌓인 돌 = 지났거나 진행 중인 배정)
  const nowMs = new Date(view.now).getTime();
  const today = todayAll.filter((b) => new Date(b.start).getTime() <= nowMs);
  const upcoming = todayAll.length - today.length;
  const startDays = [...byDay.keys()].filter((k) => byDay.get(k)!.starts.length > 0).sort();
  const past = startDays.filter((k) => k < todayKey).slice(-4);
  const future = startDays.filter((k) => k > todayKey);

  const states = today.map(stateOf);
  const count = (s: State) => states.filter((x) => x === s).length;
  const carried = new Set(today.filter((b) => b.task.remaining_percent > 0).map((b) => b.task_id)).size;
  const studied = (k: string) => (byDay.get(k)?.starts ?? []).some((b) => b.review_status === "RECORDED");
  // 연속으로 쌓은 날: 오늘(기록이 있으면)부터 거꾸로, 기록이 있는 날이 이어진 만큼
  const previousDate = (key: string) => new Date(Date.parse(key) - 86_400_000).toISOString().slice(0, 10);
  let streak = 0;
  for (let k = studied(todayKey) ? todayKey : previousDate(todayKey); studied(k); k = previousDate(k)) streak++;
  const exam = courses.filter((c) => c.exam_date >= calendarDate).sort((a, b) => a.exam_date.localeCompare(b.exam_date))[0];

  // 산 그림
  let ridge = `M0,560 L0,${RIDGE[0]![1]}`;
  for (let i = 1; i < RIDGE.length; i++) {
    const [x0, y0] = RIDGE[i - 1]!;
    const [x1, y1] = RIDGE[i]!;
    ridge += ` Q${x0 + (x1 - x0) / 2},${(y0 + y1) / 2 - 6} ${x1},${y1}`;
  }
  ridge += " L1200,560 Z";
  let trail = `M100,${base(100)}`;
  for (let x = 120; x <= SUMMIT - 10; x += 20) trail += ` L${x},${base(x) - (x > 900 ? (x - 900) * 0.3 : 0)}`;

  const tower = (blocks: Block[], x: number, r: (b: Block) => number, drop: boolean) => {
    let y = base(x);
    return blocks
      .slice()
      .reverse()
      .map((b, i) => {
        const rr = r(b);
        y -= rr * 0.94;
        const cy = y;
        y -= rr * 0.94 - 3;
        return (
          <StoneG
            key={b.block_id}
            x={x + ((i * 37) % 5) - 2}
            y={cy}
            r={rr}
            seed={b.block_id}
            minutes={(new Date(b.end).getTime() - new Date(b.start).getTime()) / 60_000}
            lie
            fill={(100 - b.task.remaining_percent) / 100}
            color={courseColor(b.task.course_id)}
            memo={!!b.task.resume_note && drop}
            unrecorded={b.review_status === "UNRECORDED" && b.task.remaining_percent > 0}
            className={drop ? "drop" : undefined}
            style={drop ? { animationDelay: `${(blocks.length - 1 - i) * 140}ms` } : undefined}
          />
        );
      });
  };
  const TX = 600;
  const pastX = past.map((_, i) => TX - 110 * (past.length - i));
  const futureXs = future.slice(0, 8).map((_, i, a) => 680 + ((SUMMIT - 50 - 680) * (i + 0.5)) / a.length);

  return (
    <section className="dayend">
      <div className="dayend-text">
        <span className="label">{formatDateLong(todayKey)} 학습일</span>
        <h1 className="hero-title">돌 {today.length}개를 쌓았어요</h1>
        <div className="stats-row" style={{ marginTop: 18 }}>
          <div><span className="label">완료</span><strong className="num">{count("done")}</strong></div>
          <div><span className="label">일부 수행</span><strong className="num">{count("partial")}</strong></div>
          <div><span className="label">0% 기록</span><strong className="num">{count("zero")}</strong></div>
          {count("unrecorded") > 0 && <div><span className="label warn-text"><i className="storm-dot" />기록 필요</span><strong className="num">{count("unrecorded")}</strong></div>}
        </div>
        {streak > 1 && <p className="lead" style={{ marginTop: 22 }}>{streak}일 연속 쌓았어요. 꾸준히 쌓은 탑 옆에는 새싹이 자라요.</p>}
        {upcoming > 0 && <p className="label" style={{ marginTop: 8 }}>오늘 아직 시작 전인 블록이 {upcoming}개 남아 있어요.</p>}
        {carried > 0 && <p className="label" style={{ marginTop: 8 }}>남은 분량이 있는 {carried}개는 메모와 함께 다음 계획으로 이어져요.</p>}
        {count("unrecorded") > 0 && <p className="label" style={{ marginTop: 8 }}>기록하지 않은 돌은 위에서 얼마나 했는지 알려 주세요. 안 한 걸로 치지 않아요.</p>}
        <div className="row" style={{ marginTop: 20, gap: 10 }}>
          <button onClick={onTomorrow}>내일 계획 보기</button>
          <button className="ghost" onClick={onBack}>오늘 목록으로</button>
        </div>
      </div>

      <svg className="mountain" viewBox="0 0 1200 560" role="img" aria-label="시험까지 이어지는 산길과 날마다 쌓은 돌탑">
        {/* 로고 무드: 선 없이 연한 세이지 산 + 결, 앞쪽 들판은 오트 */}
        <g filter={`url(#${GRAIN_L})`}>
          <path d={ridge} fill="#e3e6d2" />
          <path d="M-10,560 L-10,548 Q300,522 600,538 T1210,528 L1210,560 Z" fill="#ede7db" />
        </g>
        <path d={trail} fill="none" stroke="#b9ad99" strokeWidth={2} strokeDasharray="2 10" strokeLinecap="round" />

        {exam && (
          <g>
            <line x1={SUMMIT} y1={ridgeY(SUMMIT) + 4} x2={SUMMIT} y2={ridgeY(SUMMIT) - 44} stroke="#7a6656" strokeWidth={2.4} strokeLinecap="round" />
            <path d={`M${SUMMIT},${ridgeY(SUMMIT) - 44} Q${SUMMIT + 16},${ridgeY(SUMMIT) - 44} ${SUMMIT + 26},${ridgeY(SUMMIT) - 36} Q${SUMMIT + 14},${ridgeY(SUMMIT) - 30} ${SUMMIT},${ridgeY(SUMMIT) - 28} Z`} fill="#eba99c" filter={`url(#${GRAIN_L})`} />
            <text x={SUMMIT + 34} y={ridgeY(SUMMIT) - 40} className="svg-label strong">{formatDayKey(exam.exam_date)} {exam.name} 시험</text>
            <text x={SUMMIT + 34} y={ridgeY(SUMMIT) - 22} className="svg-label">정상까지 {daysBetween(calendarDate, exam.exam_date)}일</text>
          </g>
        )}

        {future.slice(0, 8).map((k, i) => {
          const b = byDay.get(k)!.starts[0]!;
          const x = futureXs[i]!;
          return <StoneG key={k} x={x} y={base(x) - 7} r={6} seed={`fut-${k}`} minutes={(new Date(b.end).getTime() - new Date(b.start).getTime()) / 60_000} lie fill={0} color={courseColor(b.task.course_id)} />;
        })}

        {past.map((k, i) => {
          const x = pastX[i]!;
          return (
            <g key={k}>
              {tower(byDay.get(k)!.starts, x, () => 9, false)}
              <text x={x} y={base(x) + 26} textAnchor="middle" className="svg-label num">{formatDayKey(k)}</text>
              {studied(k) && <Sprout x={x + 22} y={base(x) + 1} />}
            </g>
          );
        })}

        <g>
          {tower(today, TX, () => 11, true)}
          <text x={TX} y={base(TX) + 26} textAnchor="middle" className="svg-label strong">오늘</text>
          {studied(todayKey) && [0, 1, 2].slice(0, Math.min(3, streak)).map((j) => <Sprout key={j} x={TX + 26 + j * 17} y={base(TX) + 1} k={1.2} />)}
        </g>
      </svg>
    </section>
  );
}
