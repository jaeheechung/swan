/** GET /api/fixed-schedule 입력 검증 (#211) — 없는 날짜는 400 (500이 아님) */
import { describe, expect, it, vi } from "vitest";
import { GET } from "./route";

vi.mock("@/lib/server/repo", () => ({
  getRepo: () => ({ listClassSlots: async () => [], listCalendarBusy: async () => [], listFixedExclusions: async () => [], listCourses: async () => [] }),
  currentUserId: async () => "owner",
}));

const get = (q: string) => GET(new Request(`http://localhost/api/fixed-schedule${q}`), undefined as never);

describe("GET /api/fixed-schedule", () => {
  // 한쪽만 줘서 기본값으로 채워도 순서·최대 기간을 확인 (조용히 빈 배열·잘림 대신 400)
  it.each(["?from=2026-13-01", "?from=2026-02-30&to=2026-03-02", "?from=2026-12-10&to=2026-12-01", "?from=abc", "?from=2099-06-01", "?to=2099-01-01", "?to=2020-01-01"])("%s → 400", async (q) => {
    expect((await get(q)).status).toBe(400);
  });
  it("기본 범위는 이번 주 월요일 ~ 마지막 주 일요일(학습일, 다음 날 6시까지 포함), 빈 일정", async () => {
    const res = await get("");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { from: string; to: string; items: unknown[] };
    expect(body.items).toEqual([]);
    expect(new Date(`${body.from}T00:00:00Z`).getUTCDay()).toBe(1);
    expect(new Date(`${body.to}T00:00:00Z`).getUTCDay()).toBe(0); // 범위가 학습일이라 일요일 새벽(다음 날 0~6시)도 포함
  });
});
