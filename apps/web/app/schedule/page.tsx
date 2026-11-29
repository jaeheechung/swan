// S02 스케줄(전체 기간) — F05(조회). 오늘 목록은 홈(/) · F08/F09/F10(조정 결과·보류 후보)
import ScheduleList from "./schedule-list";

export default function SchedulePage() {
  return <ScheduleList mode="period" />;
}
