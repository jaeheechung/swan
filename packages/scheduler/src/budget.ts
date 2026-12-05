/**
 * #271 선택적 탐색(핵심 교환·복습 자리 예약·자리 다툼·고른 분배)의 계산 예산.
 *
 * 가용시간이 빠듯하면 이 탐색들이 배정 엔진을 수백~수만 번 다시 돌려 계획 생성이 수십 초~수 분 걸렸다.
 * 탐색마다 (1) 시도 횟수 상한과 (2) 배정 엔진이 한 일의 양(WorkMeter) 상한을 두고, 어느 쪽이든 닿으면
 * 그 탐색을 멈추고 그때까지 찾은 유효한 안을 쓴다.
 *
 * 구현 가정: 밀리초가 아니라 횟수·일의 양으로 자른다. 기기 속도·부하와 관계없이 같은 입력이면 같은 결과다.
 * 필수 단계(첫 배치, 복습 간격 배치, 보류된 복습을 빈자리에 넣기)는 예산과 관계없이 끝까지 한다.
 */

/** 한 번의 schedule 호출에서 배정 엔진이 한 일의 누적량 (과업을 살펴본 횟수 + 배치마다 과업·고정 구간 수). */
export interface WorkMeter {
  used: number;
}

/**
 * 탐색 하나에 쓸 수 있는 일의 양. 개발용 Mac 기준 약 1초 분량(배정 엔진이 초당 대략 1천만~2천만 단위)이다.
 * 이슈 #271 표의 입력 중에는 5과목 × 15단원 매일 19–22시 조건의 핵심 교환만 이 상한에 닿고(그래도 결과는 수정 전과 같다),
 * 나머지 탐색은 닿지 않는다.
 */
export const SEARCH_WORK_LIMIT = 16_000_000;
/** 복습 자리 다툼·고른 분배용. 끼워 볼 때마다 시간표 비교 비용이 더 들어(배정 엔진 일의 양에 안 잡힘) 절반으로 둔다. */
export const REVIEW_SEARCH_WORK_LIMIT = SEARCH_WORK_LIMIT / 2;

/** 지금부터 limit만큼 일을 더 하면 true가 되는 확인 함수. meter가 없으면(직접 호출한 테스트 등) 늘 false. */
export function searchBudget(meter: WorkMeter | undefined, limit = SEARCH_WORK_LIMIT): () => boolean {
  const start = meter?.used ?? 0;
  return () => meter !== undefined && meter.used - start >= limit;
}
