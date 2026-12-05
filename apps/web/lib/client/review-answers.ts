/**
 * 하루 정리 패널(§4.7)에서 같은 과업의 나뉜 배정에 고를 수 있는 답 (순수 함수, #273).
 *
 * 서버(submitReview)는 한 요청의 항목을 배정 시작 시각 순(같으면 split_index)으로 applyProgress하고,
 * 그 시점 잔여율이 0인 과업의 항목은 TASK_COMPLETED로 요청 전체를 거부한다 (수행률 규칙 §4.4는 바꾸지 않음).
 * 그래서 화면에서 같은 과업 안의 답을 서버 적용 순서대로 보고 거부될 답을 미리 막는다.
 *  - 앞 배정에 100%를 골랐으면: 이 배정은 아무 답도 고를 수 없음 (그 과업은 이미 다 한 것으로 기록되므로)
 *  - 뒤 배정에 답을 골랐으면: 이 배정은 100%를 고를 수 없음 (100%가 먼저 적용돼 뒤 배정이 거부되므로)
 * 100%가 아닌 답은 곱셈(잔여 × (1 − 수행률/100))이라 잔여를 넘지 않으므로 막지 않는다.
 */
export type ReviewTarget = { block_id: string; task_id: string; start: string; split_index: number };

export type ReviewChoice = {
  /** 앞 배정에서 다 했다고 답해 이 배정은 답할 수 없음 */
  locked: boolean;
  /** 뒤 배정에 답이 있어 100%를 고를 수 없음 */
  noFull: boolean;
};

const order = (a: ReviewTarget, b: ReviewTarget) =>
  Date.parse(a.start) - Date.parse(b.start) || a.split_index - b.split_index || a.block_id.localeCompare(b.block_id);

export function reviewChoices(targets: ReviewTarget[], percents: Record<string, number | null | undefined>): Record<string, ReviewChoice> {
  const byTask = new Map<string, ReviewTarget[]>();
  for (const t of targets) byTask.set(t.task_id, [...(byTask.get(t.task_id) ?? []), t]);
  const out: Record<string, ReviewChoice> = {};
  for (const list of byTask.values()) {
    const sorted = [...list].sort(order);
    sorted.forEach((t, i) => {
      out[t.block_id] = {
        locked: sorted.slice(0, i).some((x) => percents[x.block_id] === 100),
        noFull: sorted.slice(i + 1).some((x) => percents[x.block_id] != null),
      };
    });
  }
  return out;
}

/** 답 버튼을 눌렀을 때 새 답: 이미 고른 답을 다시 누르면 해제(null) */
export function toggleAnswer(current: number | null | undefined, pressed: number): number | null {
  return current === pressed ? null : pressed;
}
