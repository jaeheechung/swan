// 고정 일정 (#211): GET /api/fixed-schedule?from=YYYY-MM-DD&to=YYYY-MM-DD → {from, to, items: FixedEvent[]}
//   items: 에브리타임 수업(매주 반복을 날짜로 펼침, kind "CLASS") + Google 캘린더 일정(kind "CALENDAR"), 시각 순
//   from·to를 빼면 이번 주 월요일 ~ 마지막 시험일이 속한 주 일요일. 범위는 최대 400일 (넘으면 400)
// SWAN 과업(돌)은 GET /api/schedule — 전체 일정 화면(/weeks)이 둘을 같은 축에 그림
import { z } from "zod";
import { handler } from "@/lib/server/http";
import { getFixedSchedule } from "@/lib/server/fixed-schedule";
import { currentUserId, getRepo } from "@/lib/server/repo";
import { addDays, kstDate } from "@/lib/shared/class-schedule";
import { planWeeks } from "@/lib/shared/fixed-schedule";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const DateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD 형식이어야 합니다");
const Query = z
  .object({ from: DateKey.optional(), to: DateKey.optional() })
  .refine((q) => !q.from || !q.to || q.from <= q.to, "from은 to보다 늦을 수 없습니다")
  .refine((q) => !q.from || !q.to || Date.parse(q.to) - Date.parse(q.from) <= 400 * 86_400_000, "기간은 최대 400일입니다");

export const GET = handler(async (req) => {
  const url = new URL(req.url);
  const q = Query.parse({ from: url.searchParams.get("from") ?? undefined, to: url.searchParams.get("to") ?? undefined });
  const userId = await currentUserId();
  const repo = getRepo();
  let { from, to } = q;
  if (!from || !to) {
    const today = kstDate(Date.now());
    const courses = await repo.listCourses(userId);
    const weeks = planWeeks(today, courses.map((c) => c.exam_date));
    from ??= weeks[0]!;
    to ??= addDays(weeks.at(-1)!, 6);
  }
  return Response.json({ from, to, items: await getFixedSchedule(repo, userId, from, to) });
});
