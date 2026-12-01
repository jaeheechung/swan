// 고정 일정 (#211): GET /api/fixed-schedule?from=YYYY-MM-DD&to=YYYY-MM-DD → {from, to, items: FixedEvent[]}
//   items: 에브리타임 수업(매주 반복을 날짜로 펼침, kind "CLASS") + Google 캘린더 일정(kind "CALENDAR"), 시각 순
//   from·to는 학습일(오전 6시 경계, #179): [from 06:00, to 다음 날 06:00)과 겹치는 일정. 빼면 이번 주 ~ 마지막 시험 주 일요일.
//   한쪽만 줘도 순서·최대 400일을 확인해 어긋나면 400
// SWAN 과업(돌)은 GET /api/schedule — 전체 일정 화면(/weeks)이 둘을 같은 축에 그림
import { z } from "zod";
import { handler } from "@/lib/server/http";
import { getFixedSchedule } from "@/lib/server/fixed-schedule";
import { currentUserId, getRepo } from "@/lib/server/repo";
import { studyDayKey } from "@swan/scheduler/study-day";
import { addDays, isDateKey } from "@/lib/shared/class-schedule";
import { planWeeks } from "@/lib/shared/fixed-schedule";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const DateKey = z.string().refine(isDateKey, "있는 날짜(YYYY-MM-DD)여야 합니다");
const Range = z
  .object({ from: DateKey, to: DateKey })
  .refine((q) => q.from <= q.to, "from은 to보다 늦을 수 없습니다")
  .refine((q) => Date.parse(q.to) - Date.parse(q.from) <= 400 * 86_400_000, "기간은 최대 400일입니다");

export const GET = handler(async (req) => {
  const url = new URL(req.url);
  const raw = { from: url.searchParams.get("from") ?? undefined, to: url.searchParams.get("to") ?? undefined };
  const partial = z.object({ from: DateKey.optional(), to: DateKey.optional() }).parse(raw);
  const userId = await currentUserId();
  const repo = getRepo();
  let { from, to } = partial;
  if (!from || !to) {
    // 화면은 보통 from·to를 직접 넘김. 빠지면 이번 학습일이 속한 주 ~ 마지막 시험 주 일요일(학습일)
    const today = studyDayKey(new Date().toISOString());
    const courses = await repo.listCourses(userId);
    const weeks = planWeeks(today, courses.map((c) => c.exam_date));
    from ??= weeks[0]!;
    to ??= addDays(weeks.at(-1)!, 6);
  }
  // 한쪽만 줘서 기본값으로 채운 경우에도 순서·최대 기간을 다시 확인 (조용히 빈 배열·잘림 대신 400)
  const range = Range.parse({ from, to });
  return Response.json({ ...range, items: await getFixedSchedule(repo, userId, range.from, range.to) });
});
