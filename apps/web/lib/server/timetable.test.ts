/** 에브리타임 수업(#209)이 최초 계획·재계획의 가용시간에서 빠지는지 — 테스트 DB 사용 (에브리타임 요청은 가짜) */
import { createMockAgent, withValidation } from "@swan/agent";
import { createPrismaClient, createRepository } from "@swan/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { EverytimeTimetable } from "./everytime";
import { buildInitialPlan, clearTimetableAndReplan, importEverytimeAndReplan, replan, submitExternalSource } from "./planning";

const testDbUrl = process.env["TEST_DATABASE_URL"];
const OWNER = "owner-timetable";
const URL = "https://everytime.kr/@abcDEF123456";
// 화요일(2) 19:00–20:30 KST = 10:00–11:30 UTC
const TUE_CLASS: EverytimeTimetable = {
  label: "2026년 2학기",
  slots: [{ name: "금융공학개론", professor: "김교수", place: "302호", weekday: 2, start_minute: 19 * 60, end_minute: 20 * 60 + 30 }],
};
const overlaps = (a: { start: string; end: string }, b: { start: string; end: string }) => a.start < b.end && b.start < a.end;
const CLASS_UTC = [
  { start: "2026-12-01T10:00:00.000Z", end: "2026-12-01T11:30:00.000Z" },
  { start: "2026-12-08T10:00:00.000Z", end: "2026-12-08T11:30:00.000Z" },
];

describe.skipIf(!testDbUrl)("에브리타임 수업 시간표 → 재계획 (#209)", () => {
  const db = createPrismaClient(testDbUrl);
  const repo = createRepository(db);
  const agent = withValidation(createMockAgent());
  const now = new Date("2026-11-30T15:00:00Z"); // 12-01 00:00 KST

  afterAll(() => db.$disconnect());
  beforeEach(async () => {
    await repo.ensureUser(OWNER, "시간표 테스트");
    await repo.resetUserData(OWNER);
    const course = await repo.createCourse(OWNER, { name: "금융공학", exam_date: "2026-12-12", priority_level: "HIGH" });
    await submitExternalSource(repo, agent, OWNER, { course_id: course.course_id, kind: "SYLLABUS", text: "Ch.3 파생상품 ..." });
    // 매일 18–22시 KST 공부 가능 (화요일 수업 19–20:30과 겹침)
    await repo.replaceWeeklyAvailability(OWNER, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start_minute: 18 * 60, end_minute: 22 * 60 })));
  });

  it("불러온 수업 시간에는 배정하지 않고, 공부 가능 시간·출처는 그대로 남는다", async () => {
    const res = await importEverytimeAndReplan(repo, OWNER, URL, now, async (id) => {
      expect(id).toBe("abcDEF123456");
      return TUE_CLASS;
    });
    expect(res.source).toMatchObject({ provider: "EVERYTIME", url: URL, label: "2026년 2학기" });
    expect(res.slots).toHaveLength(1);
    const plan = await buildInitialPlan(repo, agent, OWNER, undefined, now);
    expect(plan.blocks.length).toBeGreaterThan(0);
    for (const b of plan.blocks) for (const c of CLASS_UTC) expect(overlaps(b, c)).toBe(false);
    // 화요일 18–19시·20:30–22시는 여전히 쓸 수 있음 (수업만 빠짐)
    expect((await repo.listWeeklyAvailability(OWNER)).length).toBe(7);
    expect(await repo.getTimetableSource(OWNER)).toMatchObject({ url: URL });
  });

  it("다시 불러오면 통째로 교체, 연결 해제하면 수업이 빠져 그 시간도 쓸 수 있다", async () => {
    await importEverytimeAndReplan(repo, OWNER, URL, now, async () => TUE_CLASS);
    await importEverytimeAndReplan(repo, OWNER, URL, now, async () => ({ label: null, slots: [{ ...TUE_CLASS.slots[0]!, weekday: 3 }] }));
    expect((await repo.listClassSlots(OWNER)).map((s) => s.weekday)).toEqual([3]);
    const cleared = await clearTimetableAndReplan(repo, OWNER, now);
    expect(cleared).toMatchObject({ source: null, slots: [] });
    expect(await repo.getTimetableSource(OWNER)).toBeNull();
    const view = await replan(repo, OWNER, now);
    expect(view).toBeDefined();
  });

  it("시간이 있는 수업이 없으면 저장된 수업을 지우지 않고 400 NOT_FOUND", async () => {
    await importEverytimeAndReplan(repo, OWNER, URL, now, async () => TUE_CLASS);
    await expect(importEverytimeAndReplan(repo, OWNER, URL, now, async () => ({ label: null, slots: [] }))).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await repo.listClassSlots(OWNER)).toHaveLength(1);
  });

  it("잘못된 URL은 에브리타임을 부르기 전에 400 INVALID_URL", async () => {
    let called = false;
    await expect(
      importEverytimeAndReplan(repo, OWNER, "https://example.com/x", now, async () => {
        called = true;
        return TUE_CLASS;
      }),
    ).rejects.toMatchObject({ code: "INVALID_URL", status: 400 });
    expect(called).toBe(false);
  });
});
