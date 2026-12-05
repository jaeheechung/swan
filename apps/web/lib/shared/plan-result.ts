/** 계획 확인(S01 3단계) 화면의 순수 판정 (#272) */

/** 배정된 블록이 하나도 없고 보류만 있음 — 성공 화면 대신 1단계 시간표를 확인하라고 안내 */
export const allHeld = (blocks: number, holds: number) => blocks === 0 && holds > 0;

/**
 * 시험 이름을 시험선의 어느 쪽에 붙일까.
 * 기본은 선 왼쪽인데, 맨 앞 열에서는 왼쪽 공간이 없어 가로 스크롤 영역 밖으로 잘림("금융공학 시험" → "공학 시험")
 * 구현 가정: 앞쪽 절반(열이 하나뿐이면 그 열)에서는 선 오른쪽에 붙임
 */
export const examLabelSide = (index: number, days: number): "left" | "right" => (index < Math.ceil(days / 2) ? "right" : "left");
