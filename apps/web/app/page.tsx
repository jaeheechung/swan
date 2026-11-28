// 홈 — 오늘 목록(점선 길 위의 돌)과 하루 마무리. 위쪽 왼쪽 SWAN 로고를 누르면 여기로 옴
// 전체 기간은 스케줄(/schedule)
import ScheduleList from "./schedule/schedule-list";

export default function Home() {
  return <ScheduleList mode="home" />;
}
