/**
 * 재계획 이력 (#238) — 재계획 경로마다 트리거와 결과 요약이 한 행씩 남고, 재계획이 실패하면 함께 롤백되는지.
 * 테스트 DB(TEST_DATABASE_URL), mock 에이전트. 마이그레이션은 packages/db의 global setup이 적용합니다.
 */
import { createMockAgent, withValidation } from "@swan/agent";
import type { Course } from "@swan/contracts";
import { createPrismaClient, createRepository, type ReplanTrigger, type Repository } from "@swan/db";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { GoogleConfig } from "./google-calendar";
import {
  addManualUnavailableAndReplan,
  buildInitialPlan,
  chooseCoreConflictOption,
  clearTimetableAndReplan,
  createCourseAndReplan,
  deleteCourse,
  deleteManualUnavailableAndReplan,
  disconnectGoogleCalendarAndReplan,
  importEverytimeAndReplan,
  replan,
  saveAvailabilityAndReplan,
  saveCalendarBusyAndReplan,
  saveWeeklyAvailabilityAndReplan,
  submitDailyReview,
  submitExternalSource,
  submitProgressAndReplan,
  syncGoogleCalendarAndReplan,
  updateCourseAndReplan,
  updateManualUnavailableAndReplan,
} from "./planning";
import { encryptToken } from "./token-crypto";
import type { ScheduleView } from "./views";

const testDbUrl = process.env["TEST_DATABASE_URL"];
const OWNER = "owner-replan-history";
const OTHER = "owner-replan-history-other";
const TOKEN_KEY = Buffer.alloc(32, 7);
const at = (hhmm: string, day = "01") => new Date(`2026-12-${day}T${hhmm}:00.000Z`);

describe.skipIf(!testDbUrl)("재계획 이력 (#238, 테스트 DB)", () => {
  const db = createPrismaClient(testDbUrl);
  const repo = createRepository(db);
  const agent = withValidation(createMockAgent());
  let course: Course;
  let initial: ScheduleView;

  afterAll(() => db.$disconnect());

  const triggers = async (owner = OWNER) => (await repo.listReplanEvents(owner)).map((e) => e.trigger);
  const lastEvent = async (owner = OWNER) => (await repo.listReplanEvents(owner)).at(-1)!;
  /** 이 경로를 부르면 그 트리거로 이력이 정확히 한 행 늘어남 */
  const expectRecorded = async (trigger: ReplanTrigger, run: () => Promise<unknown>) => {
    const before = await triggers();
    await run();
    expect(await triggers()).toEqual([...before, trigger]);
  };
  /** 잠금 안 저장소에서 기록 뒤(listReviewMarks — replanLocked가 이력 기록 다음에 부름)를 한 번 실패시킴 */
  const failingAfterRecordOnce = (base: Repository): Repository => {
    let failed = false;
    return {
      ...base,
      runExclusive: (ownerId, fn, opts) =>
        base.runExclusive(
          ownerId,
          (r) =>
            fn({
              ...r,
              listReviewMarks: async (...args) => {
                if (!failed) {
                  failed = true;
                  throw new Error("기록 뒤 실패 주입");
                }
                return r.listReviewMarks(...args);
              },
            }),
          opts,
        ),
    };
  };

  beforeEach(async () => {
    for (const id of [OWNER, OTHER]) {
      await repo.ensureUser(id, "이력 테스트");
      await repo.resetUserData(id);
    }
    course = await repo.createCourse(OWNER, { name: "금융공학", exam_date: "2026-12-20", priority_level: "HIGH" });
    await submitExternalSource(repo, agent, OWNER, { course_id: course.course_id, kind: "SYLLABUS", text: "Ch.3 파생상품 ..." });
    await repo.replaceAvailability(OWNER, [
      { start: "2026-12-01T09:00:00Z", end: "2026-12-01T13:00:00Z" },
      { start: "2026-12-02T09:00:00Z", end: "2026-12-02T15:00:00Z" },
    ]);
    initial = await buildInitialPlan(repo, agent, OWNER, undefined, at("00:00"));
  });

  it("최초 계획: INITIAL_PLAN 한 행, 요약은 그 재계획이 배정한 앞으로의 배정·보류 스냅숏(UTC, 배정 ID 없음)", async () => {
    const events = await repo.listReplanEvents(OWNER);
    expect(events.map((e) => [e.trigger, e.at])).toEqual([["INITIAL_PLAN", at("00:00").toISOString()]]);
    const { summary } = events[0]!;
    expect(summary.blocks).toEqual(initial.blocks.map(({ task_id, start, end }) => ({ task_id, start, end })));
    expect(summary.holds).toEqual(initial.holds.map(({ task_id, reason }) => ({ task_id, reason })));
    expect(summary.core_conflict).toBeNull();
    expect(JSON.stringify(summary)).not.toContain("blk_");
    // 다른 사용자에게는 남지 않음
    expect(await repo.listReplanEvents(OTHER)).toEqual([]);
  });

  it("수행률·하루 정리·수동 버튼: PROGRESS·DAILY_REVIEW·MANUAL. 하루 정리 재전송(duplicate)은 재계획이 없어 기록도 없음", async () => {
    const [first, second] = initial.blocks;
    // 지난 배정(09:00 시작)의 하루 정리를 먼저 — 재계획은 앞으로의 배정 ID를 바꿈
    const review = { request_id: "review-history-01", items: [{ block_id: first!.block_id, progress_percent: 0 }] };
    await expectRecorded("DAILY_REVIEW", () => submitDailyReview(repo, OWNER, review, at("11:00")));
    const before = await triggers();
    await submitDailyReview(repo, OWNER, review, at("11:01"));
    expect(await triggers()).toEqual(before);
    await expectRecorded("PROGRESS", () =>
      submitProgressAndReplan(repo, OWNER, { request_id: "req-history-01", task_id: second!.task_id, progress_percent: 30 }, at("11:10")),
    );
    const view = await replan(repo, OWNER, "MANUAL", at("11:30"));
    expect(await triggers()).toEqual(["INITIAL_PLAN", "DAILY_REVIEW", "PROGRESS", "MANUAL"]);
    // 지난 배정·기록으로 남긴 배정은 스케줄러 결과가 아니므로 요약에 없음
    const future = view.blocks.filter((b) => !b.is_past).map(({ task_id, start, end }) => ({ task_id, start, end }));
    expect((await lastEvent()).summary.blocks).toEqual(future);
    expect((await lastEvent()).at).toBe(at("11:30").toISOString());
  });

  it("가용시간 경로: AVAILABILITY·WEEKLY_AVAILABILITY·MANUAL_UNAVAILABLE_ADD/UPDATE/DELETE·CALENDAR_BUSY", async () => {
    const now = at("00:00");
    await expectRecorded("AVAILABILITY", () => saveAvailabilityAndReplan(repo, OWNER, [{ start: "2026-12-01T09:00:00Z", end: "2026-12-01T12:00:00Z" }], now));
    await expectRecorded("WEEKLY_AVAILABILITY", () => saveWeeklyAvailabilityAndReplan(repo, OWNER, [{ weekday: "TUE", start: "18:00", end: "21:00" }], now));
    let id = "";
    await expectRecorded("MANUAL_UNAVAILABLE_ADD", async () => {
      id = (await addManualUnavailableAndReplan(repo, OWNER, { start: "2026-12-01T10:00:00Z", end: "2026-12-01T11:00:00Z" }, now)).unavailable.unavailable_id;
    });
    await expectRecorded("MANUAL_UNAVAILABLE_UPDATE", () => updateManualUnavailableAndReplan(repo, OWNER, id, { start: "2026-12-01T10:00:00Z", end: "2026-12-01T10:30:00Z" }, now));
    await expectRecorded("MANUAL_UNAVAILABLE_DELETE", () => deleteManualUnavailableAndReplan(repo, OWNER, id, now));
    await expectRecorded("CALENDAR_BUSY", () => saveCalendarBusyAndReplan(repo, OWNER, [{ start: "2026-12-01T09:00:00Z", end: "2026-12-01T09:30:00Z" }], now));
  });

  it("시간표·캘린더: TIMETABLE_IMPORT·TIMETABLE_CLEAR·CALENDAR_SYNC·CALENDAR_DISCONNECT", async () => {
    const now = at("00:00");
    const CLASS = { name: "금융공학개론", professor: null, place: "302호", weekday: 2, start_minute: 19 * 60, end_minute: 20 * 60 + 30 };
    await expectRecorded("TIMETABLE_IMPORT", () => importEverytimeAndReplan(repo, OWNER, "https://everytime.kr/@abcDEF123456", now, async () => ({ label: null, slots: [CLASS] })));
    await expectRecorded("TIMETABLE_CLEAR", () => clearTimetableAndReplan(repo, OWNER, now));

    await repo.saveGoogleCalendarConnection(OWNER, { email: null, refresh_token: encryptToken("rt", TOKEN_KEY), access_token: encryptToken("at", TOKEN_KEY), access_expires_at: "2026-12-31T00:00:00Z", connected_at: now.toISOString() });
    const fetchImpl = vi.fn(async () => Response.json({ items: [] })) as unknown as typeof fetch;
    const config: GoogleConfig = { clientId: "c", clientSecret: "s", redirectUri: null, tokenKey: TOKEN_KEY };
    await expectRecorded("CALENDAR_SYNC", () => syncGoogleCalendarAndReplan(repo, OWNER, now, { config, fetchImpl }));
    await expectRecorded("CALENDAR_DISCONNECT", () => disconnectGoogleCalendarAndReplan(repo, OWNER, now, { config, fetchImpl }));
  });

  it("과목: 재계획한 등록·수정·삭제만 COURSE_CREATE·COURSE_UPDATE·COURSE_DELETE, 재계획하지 않은 변경은 기록 없음", async () => {
    const now = at("00:00");
    const before = await triggers();
    const plain = await createCourseAndReplan(repo, OWNER, { name: "인공지능", exam_date: "2026-12-14" }, now);
    expect(plain.replanned).toBe(false);
    await updateCourseAndReplan(repo, OWNER, course.course_id, { name: "금융공학(이름만)" }, now);
    expect(await triggers()).toEqual(before);

    let created = "";
    await expectRecorded("COURSE_CREATE", async () => {
      const r = await createCourseAndReplan(repo, OWNER, { name: "확률론", exam_date: "2026-12-14", exam_end_at: "2026-12-14T15:15:00+09:00" }, now);
      expect(r.replanned).toBe(true);
      created = r.course.course_id;
    });
    await expectRecorded("COURSE_UPDATE", () => updateCourseAndReplan(repo, OWNER, course.course_id, { exam_date: "2026-12-19" }, now));
    await expectRecorded("COURSE_DELETE", () => deleteCourse(repo, OWNER, created, now));
  });

  it("핵심 충돌 선택: CORE_CONFLICT_CHOICE, 요약에 두 과업과 고른 과업이 남는다", async () => {
    const CORE = OTHER;
    const NOW = new Date("2026-12-03T00:00:00.000Z");
    const raw = createMockAgent();
    const oneLearn = withValidation({
      ...raw,
      async buildInitialTasks(ctx, options) {
        const out = await raw.buildInitialTasks(ctx, options);
        const tasks = ctx.courses.map((c) => out.tasks.find((t) => t.course_id === c.course_id && t.activity === "LEARN")!);
        const ids = new Set(tasks.map((t) => t.task_id));
        return { tasks, meta: out.meta.filter((m) => ids.has(m.task_id)).map((m) => ({ ...m, estimated_minutes: 27 })) };
      },
    });
    for (const name of ["선형대수", "확률론"]) {
      const c = await repo.createCourse(CORE, { name, exam_date: "2026-12-12" });
      await submitExternalSource(repo, agent, CORE, { course_id: c.course_id, kind: "SYLLABUS", text: `${name} 실라버스` });
    }
    await repo.replaceAvailability(CORE, [{ start: "2026-12-03T10:00:00.000Z", end: "2026-12-03T10:30:00.000Z" }]);
    const conflict = (await buildInitialPlan(repo, oneLearn, CORE, undefined, NOW)).core_conflict!;
    expect((await lastEvent(CORE)).summary.core_conflict).toEqual({ task_ids: conflict.task_ids, chosen_task_id: null });

    const keep = conflict.task_ids[1];
    await chooseCoreConflictOption(repo, CORE, { conflict_id: conflict.conflict_id, keep_task_id: keep }, NOW);
    const event = await lastEvent(CORE);
    expect(await triggers(CORE)).toEqual(["INITIAL_PLAN", "CORE_CONFLICT_CHOICE"]);
    expect(event.summary.core_conflict).toEqual({ task_ids: conflict.task_ids, chosen_task_id: keep });
    expect(event.summary.blocks.map((b) => b.task_id)).toEqual([keep]);
    expect(event.summary.holds.map((h) => h.task_id)).toContain(conflict.task_ids[0]);
    // 같은 충돌·선택이 OWNER 이력에는 섞이지 않음
    expect(await triggers()).toEqual(["INITIAL_PLAN"]);
  });

  it("재계획이 이력을 기록한 뒤 실패하면 이력도, 함께 묶인 쓰기도 롤백된다 (한 잠금 트랜잭션)", async () => {
    const before = await repo.listReplanEvents(OWNER);
    const blocks = await repo.listScheduleBlocks(OWNER);
    await expect(
      addManualUnavailableAndReplan(failingAfterRecordOnce(repo), OWNER, { start: "2026-12-01T10:00:00Z", end: "2026-12-01T11:00:00Z" }, at("00:00")),
    ).rejects.toThrow("기록 뒤 실패 주입");
    expect(await repo.listReplanEvents(OWNER)).toEqual(before);
    expect(await repo.listManualUnavailable(OWNER)).toEqual([]);
    expect(await repo.listScheduleBlocks(OWNER)).toEqual(blocks);
  });

  it("단건 수행률은 수행률과 재계획이 별도 트랜잭션: 재계획이 실패하면 수행률은 남고 이력은 없으며, 재전송하면 PROGRESS가 남는다", async () => {
    const task = initial.blocks[0]!.task_id;
    const sub = { request_id: "req-history-fail", task_id: task, progress_percent: 40 };
    await expect(submitProgressAndReplan(failingAfterRecordOnce(repo), OWNER, sub, at("08:00"))).rejects.toThrow("기록 뒤 실패 주입");
    expect(await triggers()).toEqual(["INITIAL_PLAN"]);
    expect(await repo.listProgressRecords(OWNER, task)).toHaveLength(1);
    await submitProgressAndReplan(repo, OWNER, sub, at("08:01"));
    expect(await triggers()).toEqual(["INITIAL_PLAN", "PROGRESS"]);
  });
});
