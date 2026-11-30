// 주차 상세 (#212) — /weeks/[월요일 YYYY-MM-DD]. 날짜별 고정 일정 지우기(지우기 → 선택 → 확정)
import { notFound, redirect } from "next/navigation";
import { mondayOf } from "@/lib/shared/fixed-schedule";
import WeekDetail from "./week-detail";

export default async function WeekPage({ params }: { params: Promise<{ week: string }> }) {
  const { week } = await params;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(week) || Number.isNaN(Date.parse(`${week}T00:00:00Z`))) notFound();
  // 월요일이 아닌 날짜로 들어오면 그 주 월요일로
  const monday = mondayOf(week);
  if (monday !== week) redirect(`/weeks/${monday}`);
  return <WeekDetail monday={monday} />;
}
