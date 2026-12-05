/** 고정 일정 지우기(#212) → 빈 시간으로 리플래닝, 다시 동기화해도 되살아나지 않음 — 테스트 DB 사용 */
import { createMockAgent, withValidation } from "@swan/agent";
import { createPrismaClient, createRepository } from "@swan/db";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getFixedSchedule } from "./fixed-schedule";
import type { GoogleConfig } from "./google-calendar";
import {
  BadFixedEventIdError,
  buildInitialPlan,
  importEverytimeAndReplan,
  removeFixedEvents,
  replan,
  submitExternalSource,
  syncGoogleCalendarAndReplan,
} from "./planning";
import { encryptToken } from "./token-crypto";

const TOKEN_KEY = Buffer.alloc(32, 7);
const testDbUrl = process.env["TEST_DATABASE_URL"];
const OWNER = "owner-fixed-remove";
const overlaps = (a: { start: string; end: string }, b: { start: string; end: string }) => a.start < b.end && b.start < a.end;
// 화요일 19:00–20:30 KST 수업. 공부 가능 시간은 매일 20:30–23:00 뿐 → 수업을 지우면 그 시간이 새로 생김
const CLASS = { name: "금융공학개론", professor: null, place: "302호", weekday: 2, start_minute: 19 * 60, end_minute: 20 * 60 + 30 };
const DEC1_CLASS = { start: "2026-12-01T10:00:00.000Z", end: "2026-12-01T11:30:00.000Z" };
const DEC8_CLASS = { start: "2026-12-08T10:00:00.000Z", end: "2026-12-08T11:30:00.000Z" };

describe.skipIf(!testDbUrl)("고정 일정 지우기 → 리플래닝 (#212)", () => {
  const db = createPrismaClient(testDbUrl);
  const repo = createRepository(db);
  const agent = withValidation(createMockAgent());
  const now = new Date("2026-11-30T15:00:00Z"); // 12-01 00:00 KST

  afterAll(() => db.$disconnect());
  beforeEach(async () => {
    await repo.ensureUser(OWNER, "고정 일정 지우기");
    await repo.resetUserData(OWNER);
    const course = await repo.createCourse(OWNER, { name: "금융공학", exam_date: "2026-12-12", priority_level: "HIGH" });
    await submitExternalSource(repo, agent, OWNER, { course_id: course.course_id, kind: "SYLLABUS", text: "Ch.3 파생상품 ..." });
    await repo.replaceWeeklyAvailability(OWNER, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start_minute: 20 * 60 + 30, end_minute: 23 * 60 })));
    await importEverytimeAndReplan(repo, OWNER, "https://everytime.kr/@abcDEF123456", now, async () => ({ label: null, slots: [CLASS] }));
    await buildInitialPlan(repo, agent, OWNER, undefined, now);
  });

  it("이번 주 화요일 수업만 지우면 그날만 빠지고, 리플래닝하면 그 시간에 공부가 놓인다 (다음 주 화요일은 그대로)", async () => {
    const before = await getFixedSchedule(repo, OWNER, "2026-11-30", "2026-12-13");
    expect(before.map((f) => f.date)).toEqual(["2026-12-01", "2026-12-08"]);
    const before1 = (await replan(repo, OWNER, "MANUAL", now)).blocks;
    expect(before1.some((b) => overlaps(b, DEC1_CLASS))).toBe(false);

    const id = before[0]!.id;
    expect(await removeFixedEvents(repo, OWNER, [id], now)).toEqual({ removed: 1 });
    // 같은 키를 다시 보내도 중복 기록 없음
    expect(await removeFixedEvents(repo, OWNER, [id], now)).toEqual({ removed: 0 });
    const after = await getFixedSchedule(repo, OWNER, "2026-11-30", "2026-12-13");
    expect(after.map((f) => f.date)).toEqual(["2026-12-08"]);

    const view = await replan(repo, OWNER, "MANUAL", now);
    expect(view.blocks.some((b) => overlaps(b, DEC1_CLASS))).toBe(true); // 빈 공간으로 인식돼 활용
    expect(view.blocks.some((b) => overlaps(b, DEC8_CLASS))).toBe(false); // 다음 주 수업은 그대로 고정
  });

  it("지운 캘린더 일정은 바쁜 시간에서 빠지고, 다시 동기화해도 되살아나지 않는다", async () => {
    await repo.saveGoogleCalendarConnection(OWNER, { email: null, refresh_token: encryptToken("rt", TOKEN_KEY), access_token: encryptToken("at", TOKEN_KEY), access_expires_at: "2026-12-31T00:00:00Z", connected_at: now.toISOString() });
    const ev = { id: "e1", summary: "동아리", start: { dateTime: "2026-12-02T21:00:00+09:00" }, end: { dateTime: "2026-12-02T22:00:00+09:00" } };
    const fetchImpl = vi.fn(async () => Response.json({ items: [ev] }));
    const config: GoogleConfig = { clientId: "c", clientSecret: "s", redirectUri: null, tokenKey: TOKEN_KEY };
    const synced = await syncGoogleCalendarAndReplan(repo, OWNER, now, { config, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(synced.busy).toHaveLength(1);

    expect(await removeFixedEvents(repo, OWNER, [`cal:${synced.busy[0]!.busy_id}`], now)).toEqual({ removed: 1 });
    expect(await repo.listCalendarBusy(OWNER)).toEqual([]);
    const again = await syncGoogleCalendarAndReplan(repo, OWNER, now, { config, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(again.busy).toEqual([]);
    expect(again.status.event_count).toBe(0);
  });

  it("화면이 들고 있던 키(cal:이벤트 키)는 다시 동기화한 뒤에도 지울 수 있고, Google에서 시간을 옮긴 일정은 다시 막는다", async () => {
    await repo.saveGoogleCalendarConnection(OWNER, { email: null, refresh_token: encryptToken("rt", TOKEN_KEY), access_token: encryptToken("at", TOKEN_KEY), access_expires_at: "2026-12-31T00:00:00Z", connected_at: now.toISOString() });
    let ev = { id: "e2", summary: "스터디", start: { dateTime: "2026-12-03T21:00:00+09:00" }, end: { dateTime: "2026-12-03T22:00:00+09:00" } };
    const fetchImpl = vi.fn(async () => Response.json({ items: [ev] }));
    const config: GoogleConfig = { clientId: "c", clientSecret: "s", redirectUri: null, tokenKey: TOKEN_KEY };
    const deps = { config, fetchImpl: fetchImpl as unknown as typeof fetch };
    await syncGoogleCalendarAndReplan(repo, OWNER, now, deps);
    const [shown] = (await getFixedSchedule(repo, OWNER, "2026-11-30", "2026-12-06")).filter((f) => f.kind === "CALENDAR");
    expect(shown!.id).toBe("cal:google:e2");
    await syncGoogleCalendarAndReplan(repo, OWNER, now, deps); // busy_id가 새로 바뀜
    expect(await removeFixedEvents(repo, OWNER, [shown!.id], now)).toEqual({ removed: 1 });
    expect((await syncGoogleCalendarAndReplan(repo, OWNER, now, deps)).busy).toEqual([]);
    // 같은 일정을 목요일 → 금요일로 옮기면 새 일정으로 보고 다시 막음
    ev = { ...ev, start: { dateTime: "2026-12-04T21:00:00+09:00" }, end: { dateTime: "2026-12-04T22:00:00+09:00" } };
    const moved = await syncGoogleCalendarAndReplan(repo, OWNER, now, deps);
    expect(moved.busy).toEqual([expect.objectContaining({ event_key: "google:e2", start: "2026-12-04T12:00:00.000Z" })]);
  });

  it("시간표를 다시 불러와도 같은 수업(과목·요일·시각)의 날짜별 제외는 새 수업 ID로 옮겨 유지하고, 빠진 수업의 제외만 사라진다", async () => {
    const [first] = await getFixedSchedule(repo, OWNER, "2026-11-30", "2026-12-06");
    await removeFixedEvents(repo, OWNER, [first!.id], now);
    expect((await repo.listFixedExclusions(OWNER)).length).toBe(1);
    await importEverytimeAndReplan(repo, OWNER, "https://everytime.kr/@abcDEF123456", now, async () => ({ label: null, slots: [CLASS] }));
    const kept = await repo.listFixedExclusions(OWNER);
    expect(kept).toHaveLength(1);
    const [newSlot] = await repo.listClassSlots(OWNER);
    expect(kept[0]!.ref_key).toBe(`${newSlot!.slot_id}|2026-12-01`);
    expect((await getFixedSchedule(repo, OWNER, "2026-11-30", "2026-12-06")).filter((f) => f.kind === "CLASS")).toEqual([]);
    // 시간표에서 그 수업이 빠지면 제외 기록도 사라짐
    await importEverytimeAndReplan(repo, OWNER, "https://everytime.kr/@abcDEF123456", now, async () => ({ label: null, slots: [{ ...CLASS, start_minute: 9 * 60, end_minute: 10 * 60 }] }));
    expect(await repo.listFixedExclusions(OWNER)).toEqual([]);
  });

  it("직접 넣은 바쁜 시간(이벤트 키 없음)을 지운 기록은 바쁜 시간을 다시 저장하면 정리된다", async () => {
    const [busy] = await repo.replaceCalendarBusy(OWNER, [{ start: "2026-12-02T12:00:00.000Z", end: "2026-12-02T13:00:00.000Z" }]);
    await removeFixedEvents(repo, OWNER, [`cal:${busy!.busy_id}`], now);
    expect((await repo.listFixedExclusions(OWNER)).map((x) => x.ref_key)).toEqual([expect.stringMatching(/^busy:/)]);
    await repo.replaceCalendarBusy(OWNER, [{ start: "2026-12-03T12:00:00.000Z", end: "2026-12-03T13:00:00.000Z" }]);
    expect(await repo.listFixedExclusions(OWNER)).toEqual([]);
  });

  it("끝난 지 2일이 넘은 제외 기록은 다음 지우기 때 정리된다", async () => {
    const [first, second] = await getFixedSchedule(repo, OWNER, "2026-11-30", "2026-12-13");
    await removeFixedEvents(repo, OWNER, [first!.id], now); // 12-01 수업
    const later = new Date("2026-12-04T15:00:00Z"); // 12-01 수업이 끝난 지 2일 넘음
    await removeFixedEvents(repo, OWNER, [second!.id], later); // 12-08 수업
    expect((await repo.listFixedExclusions(OWNER)).map((x) => x.ref_key)).toEqual([`${second!.ref}|2026-12-08`]);
  });

  it("키 형식이 틀리면 400, 없는 수업·날짜·일정은 404", async () => {
    await expect(removeFixedEvents(repo, OWNER, ["oops"], now)).rejects.toBeInstanceOf(BadFixedEventIdError);
    await expect(removeFixedEvents(repo, OWNER, ["class:x:2026-02-30"], now)).rejects.toBeInstanceOf(BadFixedEventIdError);
    await expect(removeFixedEvents(repo, OWNER, ["class:nope:2026-12-01"], now)).rejects.toMatchObject({ name: expect.any(String) });
    const [first] = await getFixedSchedule(repo, OWNER, "2026-11-30", "2026-12-06");
    await expect(removeFixedEvents(repo, OWNER, [`class:${first!.ref}:2026-12-02`], now)).rejects.toThrow(/수업이 없습니다/);
    await expect(removeFixedEvents(repo, OWNER, ["cal:busy_none"], now)).rejects.toThrow(/찾을 수 없습니다/);
    expect(await repo.listFixedExclusions(OWNER)).toEqual([]);
  });
});
