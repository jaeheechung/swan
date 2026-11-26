/**
 * 계획·재계획·수행률 서비스 테스트 — 테스트용 DB(TEST_DATABASE_URL), mock 에이전트(검증 래퍼 포함).
 * 명세 §10.2 사례를 이름에 그대로 씁니다. 마이그레이션은 packages/db의 global setup이 적용합니다.
 */
import { AgentInputError, AgentOutputError, createMockAgent, type StudyIntensity, type SwanAgent, withValidation } from "@swan/agent";
import type { Course } from "@swan/contracts";
import {
  ConflictError,
  CourseNotDeletableError,
  createPrismaClient,
  createRepository,
  ExtraRequestInProgressError,
  NotFoundError,
  PlanValidationError,
  type Repository,
  RequestIdReusedError,
  ResumeNoteUpdate,
  SourceNotReplaceableError,
} from "@swan/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  buildInitialPlan,
  chooseCoreConflictOption,
  CoreConflictStaleError,
  deleteCourse,
  EMPTY_RESULT_KEPT_WARNING,
  EXTRA_EMPTY_MESSAGE,
  EXTRA_MAX_NEW_TASKS,
  ExtraRequestLimitError,
  getOverview,
  getScheduleView,
  getTaskDetail,
  loadReplanInput,
  NotInConflictError,
  PROBLEM_LIST_REMOVED_WARNING,
  replan,
  requestExtraBlocks,
  saveAvailabilityAndReplan,
  saveCalendarBusyAndReplan,
  saveWeeklyAvailabilityAndReplan,
  submitDailyReview,
  submitExternalSource,
  submitProgressAndReplan,
  submitSyllabusUpload,
  updateCourseAndReplan,
  updateTaskNote,
} from "./planning";
import type { ScheduleView } from "./views";

const testDbUrl = process.env["TEST_DATABASE_URL"];
const OWNER = "owner-web";

const at = (hhmm: string, day = "01") => new Date(`2026-12-${day}T${hhmm}:00.000Z`);
const minutes = (b: { start: string; end: string }) => (new Date(b.end).getTime() - new Date(b.start).getTime()) / 60000;
const blocksOf = (v: ScheduleView, taskId: string) => v.blocks.filter((b) => b.task_id === taskId);

describe.skipIf(!testDbUrl)("계획·재계획·수행률 서비스 (테스트 DB)", () => {
  const db = createPrismaClient(testDbUrl);
  const repo = createRepository(db);
  const agent = withValidation(createMockAgent());
  let course: Course;
  let initial: ScheduleView;

  afterAll(() => db.$disconnect());

  beforeEach(async () => {
    // 모든 테이블 비우기 (마이그레이션 기록 제외)
    const rows = await db.$queryRaw<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
    if (rows.length) await db.$executeRawUnsafe(`TRUNCATE ${rows.map((r) => `"${r.tablename}"`).join(", ")} CASCADE`);

    await repo.ensureUser(OWNER, "웹 테스트");
    course = await repo.createCourse(OWNER, { name: "금융공학", exam_date: "2026-12-20", priority_level: "HIGH" });
    await submitExternalSource(repo, agent, OWNER, { course_id: course.course_id, kind: "SYLLABUS", text: "Ch.3 파생상품 ..." });
    await submitExternalSource(repo, agent, OWNER, { course_id: course.course_id, kind: "RECALL_PROBLEM_LIST", text: "2025년 기출 3-5번" });
    await repo.replaceAvailability(OWNER, [
      { start: "2026-12-01T09:00:00Z", end: "2026-12-01T13:00:00Z" },
      { start: "2026-12-02T09:00:00Z", end: "2026-12-02T15:00:00Z" },
    ]);
    initial = await buildInitialPlan(repo, agent, OWNER, undefined, at("00:00"));
  });

  /** 잠금 안 저장소의 replaceSchedule을 처음 한 번만 실패시키는 저장소 (재계획 실패 주입) */
  const failingReplanOnce = (base: Repository): Repository => {
    let failed = false;
    return {
      ...base,
      runExclusive: (ownerId, fn, opts) =>
        base.runExclusive(
          ownerId,
          (r) =>
            fn({
              ...r,
              replaceSchedule: async (...args) => {
                if (!failed) {
                  failed = true;
                  throw new Error("재계획 실패 주입");
                }
                return r.replaceSchedule(...args);
              },
            }),
          opts,
        ),
    };
  };

  it("최초 계획: 블록은 60분 이하, 가용시간 안, 첫 배정은 학습", () => {
    expect(initial.blocks.length).toBeGreaterThan(0);
    for (const b of initial.blocks) {
      expect(minutes(b)).toBeLessThanOrEqual(60);
      expect(b.is_past).toBe(false);
    }
    expect(initial.blocks[0]!.task.activity).toBe("LEARN");
    expect(initial.blocks[0]!.start).toBe("2026-12-01T09:00:00.000Z");
  });

  it("최초 계획은 과목당 한 번 — 이미 계획이 있으면 409", async () => {
    await expect(buildInitialPlan(repo, agent, OWNER, undefined, at("00:00"))).rejects.toBeInstanceOf(ConflictError);
    await expect(buildInitialPlan(repo, agent, OWNER, [course.course_id], at("00:00"))).rejects.toBeInstanceOf(ConflictError);
  });

  describe("학습 강도 (F04, #113)", () => {
    /** 구현체가 받은 강도와 대상 과목을 기록하는 에이전트 (검증 래퍼 포함) */
    const recording = () => {
      const raw = createMockAgent();
      const seen: { intensity: unknown; courses: string[] }[] = [];
      const a = withValidation({
        ...raw,
        async buildInitialTasks(ctx, options) {
          seen.push({ intensity: options?.intensity, courses: ctx.courses.map((c) => c.course_id) });
          return raw.buildInitialTasks(ctx, options);
        },
      });
      return { agent: a, seen };
    };
    const scopedCourse = async (name: string) => {
      const c = await repo.createCourse(OWNER, { name, exam_date: "2026-12-20" });
      await submitExternalSource(repo, agent, OWNER, { course_id: c.course_id, kind: "SYLLABUS", text: `${name} 실라버스` });
      return c;
    };

    it("강도를 보내지 않으면 기본값 STANDARD, 명시한 값은 대상 과목 전체의 에이전트 입력에 그대로", async () => {
      const c2 = await scopedCourse("선형대수");
      const c3 = await scopedCourse("확률론");
      const rec = recording();
      await buildInitialPlan(repo, rec.agent, OWNER, [c2.course_id], at("00:00"));
      await buildInitialPlan(repo, rec.agent, OWNER, undefined, at("00:00"), { intensity: "REINFORCED" });
      expect(rec.seen).toEqual([
        { intensity: "STANDARD", courses: [c2.course_id] },
        { intensity: "REINFORCED", courses: [c3.course_id] },
      ]);
    });

    it("허용하지 않은 강도는 입력 오류(AgentInputError → 400)이고 아무것도 저장하지 않는다", async () => {
      const c2 = await scopedCourse("선형대수");
      const rec = recording();
      const before = (await repo.loadPlanData(OWNER)).tasks.length;
      await expect(
        buildInitialPlan(repo, rec.agent, OWNER, [c2.course_id], at("00:00"), { intensity: "MAX" as StudyIntensity }),
      ).rejects.toBeInstanceOf(AgentInputError);
      expect(rec.seen).toEqual([]);
      expect((await repo.loadPlanData(OWNER)).tasks.length).toBe(before);
    });
  });

  it("처음 블록을 70% 수행하고 종료 → 잔여 100→30, 메모 유지, 실제시간은 따로, 같은 블록이 줄어든 시간으로 재배치", async () => {
    const first = initial.blocks[0]!;
    const taskId = first.task_id;
    const before = blocksOf(initial, taskId).reduce((s, b) => s + minutes(b), 0);
    expect(before).toBe(60);

    const s = await repo.startSession(OWNER, { task_id: taskId, block_id: first.block_id, at: at("09:00").toISOString() });
    await repo.applyTimerEvent(OWNER, s.session_id, "PAUSE", at("09:20").toISOString());
    await repo.applyTimerEvent(OWNER, s.session_id, "RESUME", at("09:25").toISOString());
    const ended = await repo.applyTimerEvent(OWNER, s.session_id, "END", at("09:50").toISOString());
    expect(ended.active_seconds).toBe(45 * 60); // 정지 5분 제외

    const r = await submitProgressAndReplan(
      repo,
      OWNER,
      { request_id: "req-70-percent", task_id: taskId, session_id: s.session_id, progress_percent: 70, note: "5번의 마지막 계산을 다시 볼 것" },
      at("09:51"),
    );
    expect(r.duplicate).toBe(false);
    expect(r.task.task_id).toBe(taskId);
    expect(r.task.remaining_percent).toBe(30);
    expect(r.task.resume_note).toBe("5번의 마지막 계산을 다시 볼 것");
    expect(r.record).toMatchObject({ remaining_before: 100, remaining_after: 30, progress_percent: 70 });

    // 60분 × 잔여율 30% = 18분. 시간표에 배정하는 길이는 20분이다.
    const after = blocksOf(r.schedule, taskId).filter((b) => !b.is_past);
    expect(after.length).toBeGreaterThan(0);
    expect(after.reduce((sum, b) => sum + minutes(b), 0)).toBe(20);
    expect(after.reduce((sum, b) => sum + minutes(b), 0)).toBeLessThan(before);
    for (const b of after) {
      expect(new Date(b.start).getTime()).toBeGreaterThanOrEqual(at("09:51").getTime());
      expect(b.task.resume_note).toBe("5번의 마지막 계산을 다시 볼 것");
    }

    const detail = await getTaskDetail(repo, OWNER, taskId, at("09:52"));
    expect(detail.total_active_seconds).toBe(45 * 60);
    expect(detail.progress_records).toHaveLength(1);
    expect(detail.active_session).toBeNull();
  });

  it("같은 수행 응답은 한 번만 적용 — 재전송은 duplicate: true, 잔여율·기록 그대로", async () => {
    const taskId = initial.blocks[0]!.task_id;
    const sub = { request_id: "req-dup-0001", task_id: taskId, progress_percent: 70, note: null };
    const first = await submitProgressAndReplan(repo, OWNER, sub, at("08:00"));
    const again = await submitProgressAndReplan(repo, OWNER, sub, at("08:01"));
    expect(first.duplicate).toBe(false);
    expect(again.duplicate).toBe(true);
    expect(again.task.remaining_percent).toBe(30);
    expect(again.record.record_id).toBe(first.record.record_id);
    expect(await repo.listProgressRecords(OWNER, taskId)).toHaveLength(1);
  });

  it("잔여 30%인 블록을 이어서 50% 수행 → 30→15, 이어서 100% → 0(완료)이면 다시 배정되지 않음", async () => {
    const taskId = initial.blocks[0]!.task_id;
    await submitProgressAndReplan(repo, OWNER, { request_id: "req-seq-0001", task_id: taskId, progress_percent: 70 }, at("08:00"));
    const half = await submitProgressAndReplan(repo, OWNER, { request_id: "req-seq-0002", task_id: taskId, progress_percent: 50 }, at("08:10"));
    expect(half.task.remaining_percent).toBe(15);
    const done = await submitProgressAndReplan(repo, OWNER, { request_id: "req-seq-0003", task_id: taskId, progress_percent: 100 }, at("08:20"));
    expect(done.task.remaining_percent).toBe(0);
    expect(blocksOf(done.schedule, taskId)).toHaveLength(0);
    expect(done.schedule.holds.find((h) => h.task_id === taskId)).toBeUndefined();
  });

  it("예정 시각이 지난 뒤 미수행을 확인 → 0% 응답은 잔여율 유지(완료 아님), 지난 시간에는 다시 배치하지 않음", async () => {
    const first = initial.blocks[0]!; // 12-01 09:00 시작
    const now = at("11:30");
    const r = await submitProgressAndReplan(repo, OWNER, { request_id: "req-zero-001", task_id: first.task_id, progress_percent: 0 }, now);
    expect(r.duplicate).toBe(false);
    expect(r.task.remaining_percent).toBe(100);
    const future = r.schedule.blocks.filter((b) => !b.is_past);
    expect(future.length).toBeGreaterThan(0);
    for (const b of future) expect(new Date(b.start).getTime()).toBeGreaterThanOrEqual(now.getTime());
    // 이미 끝난 배정은 기록으로 남음
    expect(r.schedule.blocks.some((b) => b.is_past && b.task_id === first.task_id)).toBe(true);
    expect(blocksOf(r.schedule, first.task_id).filter((b) => !b.is_past).reduce((s, b) => s + minutes(b), 0)).toBe(60);
  });

  it("실행 중 과업 보호 — 진행 중 세션의 배정은 재계획에서 남고, 그 구간에 다른 배정이 겹치지 않음", async () => {
    const target = initial.blocks.find((b) => b.start === "2026-12-01T10:00:00.000Z") ?? initial.blocks[1]!;
    await repo.startSession(OWNER, { task_id: target.task_id, block_id: target.block_id, at: target.start });
    const v = await replan(repo, OWNER, new Date(new Date(target.start).getTime() + 5 * 60000));
    const kept = v.blocks.find((b) => b.block_id === target.block_id);
    expect(kept).toBeDefined();
    // 지난 배정(기록) 외에는 실행 중인 그 배정 하나만 — 같은 Task를 새로 배치하지 않음
    expect(blocksOf(v, target.task_id).filter((b) => !b.is_past)).toEqual([kept]);
    for (const b of v.blocks) {
      if (b.block_id === target.block_id) continue;
      const overlap = new Date(b.start) < new Date(target.end) && new Date(b.end) > new Date(target.start);
      expect(overlap).toBe(false);
    }
  });

  it("실행 중인 첫 학습이 재배정 목록에서 빠져도 기출의 선행조건으로 남는다", async () => {
    const learning = initial.blocks.find(b => b.task.activity === "LEARN")!;
    await repo.startSession(OWNER, { task_id: learning.task_id, block_id: learning.block_id, at: learning.start });
    const view = await replan(repo, OWNER, new Date(Date.parse(learning.start) + 60_000));
    expect(view.blocks.some(b => b.task.activity === "RECALL" && !b.is_past)).toBe(false);
    expect(view.holds.some(h => h.reason === "PREREQUISITE")).toBe(true);
  });

  it("가용시간이 줄면 남은 과업을 다시 계산하고 용량 부족은 보류 후보로 — 보류 ≠ 삭제, 부분 수행과 동시 표시", async () => {
    const taskId = initial.blocks[0]!.task_id;
    await submitProgressAndReplan(repo, OWNER, { request_id: "req-cap-0001", task_id: taskId, progress_percent: 70, note: "메모" }, at("08:00"));
    await repo.replaceAvailability(OWNER, [{ start: "2026-12-01T09:00:00Z", end: "2026-12-01T09:30:00Z" }]);
    const v = await replan(repo, OWNER, at("08:00"));
    expect(v.holds.length).toBeGreaterThan(0);

    const overview = await getOverview(repo, OWNER, at("08:00"));
    const tasks = overview.courses[0]!.activities.flatMap((a) => a.tasks);
    // 보류 후보도 전체 과업 목록에 남고 완료로 집계되지 않음
    expect(tasks).toHaveLength((await repo.loadPlanData(OWNER)).tasks.length);
    for (const h of v.holds) {
      const t = tasks.find((x) => x.task_id === h.task_id)!;
      expect(t.hold).toEqual({ reason: h.reason });
      expect(t.is_completed).toBe(false);
    }
    const partial = tasks.find((t) => t.task_id === taskId)!;
    expect(partial).toMatchObject({ is_partially_done: true, remaining_percent: 30, resume_note: "메모" });
  });

  it("S03 중단원 묶음 (mock 계획, #104) — 대단원·중단원 아래와 unassigned를 합치면 모든 과업이 정확히 한 번, 첫 중단원의 학습과 인출이 같은 중단원 아래", async () => {
    const plan = await repo.loadPlanData(OWNER);
    const overview = await getOverview(repo, OWNER, at("08:00"));
    const c = overview.courses[0]!;
    const placed = [...c.chapters.flatMap((ch) => ch.units.flatMap((u) => u.activities.flatMap((a) => a.tasks))), ...c.unassigned];
    expect(placed.map((t) => t.task_id).sort()).toEqual(plan.tasks.map((t) => t.task_id).sort());
    expect(c.counts.tasks).toBe(plan.tasks.length);
    expect(c.chapters.map((ch) => ch.chapter_id)).toEqual(plan.chapters.map((ch) => ch.chapter_id));

    const firstUnit = c.chapters[0]!.units[0]!;
    const activities = firstUnit.activities.filter((a) => a.tasks.length > 0).map((a) => a.activity);
    expect(activities).toEqual(expect.arrayContaining(["LEARN", "RECALL"]));
    for (const t of firstUnit.activities.flatMap((a) => a.tasks)) expect(t.unit_ids[0]).toBe(firstUnit.unit_id);
  });

  describe("메모만 수정 (F07)", () => {
    const snapshot = async (now: Date) => {
      const v = await getScheduleView(repo, OWNER, now);
      return {
        blocks: v.blocks.map((b) => ({ block_id: b.block_id, task_id: b.task_id, start: b.start, end: b.end })),
        holds: v.holds,
        records: (await repo.listProgressRecords(OWNER)).length,
      };
    };

    it("메모만 수정 — 명시적 수행률·추가 요청이 없으면 완료율이나 새 블록이 자동 생성되지 않는다", async () => {
      const taskId = initial.blocks[0]!.task_id;
      await submitProgressAndReplan(repo, OWNER, { request_id: "req-note-70", task_id: taskId, progress_percent: 70 }, at("09:51"));
      const before = await snapshot(at("09:52"));

      const r = await updateTaskNote(repo, OWNER, taskId, { note: "4번부터" });
      expect(r.task).toMatchObject({ task_id: taskId, remaining_percent: 30, resume_note: "4번부터" });
      expect(await snapshot(at("09:52"))).toEqual(before);
    });

    it("실행 중 세션이 있어도 메모를 수정할 수 있고 세션은 그대로다", async () => {
      const first = initial.blocks[0]!;
      const s = await repo.startSession(OWNER, { task_id: first.task_id, block_id: first.block_id, at: at("09:00").toISOString() });
      const r = await updateTaskNote(repo, OWNER, first.task_id, { note: "실행 중 메모" });
      expect(r.task.resume_note).toBe("실행 중 메모");
      const active = await repo.getActiveSession(OWNER, first.task_id);
      expect(active).toMatchObject({ session_id: s.session_id, status: "RUNNING" });
    });

    it("다른 사용자의 블록 메모 수정은 NotFoundError (404)", async () => {
      await repo.ensureUser("other-web", "다른 사용자");
      const taskId = initial.blocks[0]!.task_id;
      await expect(updateTaskNote(repo, "other-web", taskId, { note: "남의 메모" })).rejects.toBeInstanceOf(NotFoundError);
    });

    it("메모를 null로 지워도 잔여율은 그대로", async () => {
      const taskId = initial.blocks[0]!.task_id;
      await submitProgressAndReplan(repo, OWNER, { request_id: "req-note-50", task_id: taskId, progress_percent: 50, note: "3번까지" }, at("09:51"));
      const r = await updateTaskNote(repo, OWNER, taskId, { note: null });
      expect(r.task).toMatchObject({ remaining_percent: 50, resume_note: null });
    });
  });

  describe("과목 수정·삭제 (F01, #80)", () => {
    const ids = (v: ScheduleView) => v.blocks.map((b) => b.block_id).sort();
    const courseBlocks = (v: ScheduleView, courseId = course.course_id) => v.blocks.filter((b) => b.task.course_id === courseId);
    const addCourse = async (name: string, withScope: boolean) => {
      const c = await repo.createCourse(OWNER, { name, exam_date: "2026-12-18", priority_level: "NORMAL" });
      if (withScope) await submitExternalSource(repo, agent, OWNER, { course_id: c.course_id, kind: "SYLLABUS", text: `${name} Ch.1 ...` });
      return c;
    };

    it("시험일을 앞당기면 그 과목의 배정이 새 시험일 전으로만 들어간다", async () => {
      const r = await updateCourseAndReplan(repo, OWNER, course.course_id, { exam_date: "2026-12-02" }, at("00:00"));
      expect(r.replanned).toBe(true);
      expect(r.course).toMatchObject({ exam_date: "2026-12-02", priority_level: "HIGH" });
      const blocks = courseBlocks(r.schedule);
      expect(blocks.length).toBeGreaterThan(0);
      for (const b of blocks) expect(new Date(b.end).getTime()).toBeLessThanOrEqual(new Date("2026-12-02T00:00:00Z").getTime());
      // 12-02 가용시간에 있던 배정은 새 시험일 뒤라 빠지고, 넣지 못한 블록은 보류 후보.
      // 학습은 용량 부족, 그 과목의 인출·복습은 첫 학습이 모두 배정되기 전이면 선행 대기(#95·#139)
      expect(initial.blocks.some((b) => b.start >= "2026-12-02")).toBe(true);
      expect(r.schedule.holds.length).toBeGreaterThan(0);
      expect(r.schedule.holds.some((h) => h.reason === "NO_CAPACITY")).toBe(true);
      for (const h of r.schedule.holds) expect(["NO_CAPACITY", "PREREQUISITE"]).toContain(h.reason);
      for (const h of r.schedule.holds.filter((x) => x.task.activity === "LEARN")) expect(h.reason).toBe("NO_CAPACITY");
      // 저장된 배정도 같음
      expect((await repo.listScheduleBlocks(OWNER)).map((b) => b.block_id).sort()).toEqual(ids(r.schedule));
    });

    it("이름만 바꾸면 배정 ID가 그대로다 (재계획 없음)", async () => {
      const r = await updateCourseAndReplan(repo, OWNER, course.course_id, { name: "금융공학 II" }, at("00:00"));
      expect(r.replanned).toBe(false);
      expect(r.course).toEqual({ ...course, name: "금융공학 II" });
      expect(r.course.priority_level).toBe("HIGH");
      expect(ids(r.schedule)).toEqual(ids(initial));
      const holdKeys = (v: ScheduleView) => v.holds.map((h) => ({ task_id: h.task_id, reason: h.reason, computed_at: h.computed_at }));
      expect(holdKeys(r.schedule)).toEqual(holdKeys(initial));
      // 화면 표시용 과목 이름만 새 이름으로
      expect(courseBlocks(r.schedule).every((b) => b.task.course_name === "금융공학 II")).toBe(true);
    });

    it("시험일·중요도를 같은 값으로 다시 보내면 재계획하지 않는다", async () => {
      const r = await updateCourseAndReplan(repo, OWNER, course.course_id, { exam_date: course.exam_date, priority_level: course.priority_level }, at("00:00"));
      expect(r.replanned).toBe(false);
      expect(ids(r.schedule)).toEqual(ids(initial));
    });

    it("중요도를 바꾸면 재계획한다", async () => {
      const r = await updateCourseAndReplan(repo, OWNER, course.course_id, { priority_level: "LOW" }, at("00:00"));
      expect(r.replanned).toBe(true);
      expect(r.course.priority_level).toBe("LOW");
      // 과목이 하나라 배치는 같고 배정 ID만 새로 만들어짐
      expect(r.schedule.blocks.length).toBe(initial.blocks.length);
      expect(ids(r.schedule)).not.toEqual(ids(initial));
    });

    it("블록이 없는 과목의 시험일을 바꾸면 재계획하지 않는다 (다른 과목 배정 ID 그대로)", async () => {
      const c2 = await addCourse("선형대수", true);
      const r = await updateCourseAndReplan(repo, OWNER, c2.course_id, { exam_date: "2026-12-05" }, at("00:00"));
      expect(r.replanned).toBe(false);
      expect(r.course.exam_date).toBe("2026-12-05");
      expect(ids(r.schedule)).toEqual(ids(initial));
    });

    it("실행 기록이 있는 과목 삭제는 409(COURSE_HAS_RECORDS)이고 기록이 남아 있다", async () => {
      const first = initial.blocks[0]!;
      const s = await repo.startSession(OWNER, { task_id: first.task_id, block_id: first.block_id, at: at("09:00").toISOString() });
      await repo.applyTimerEvent(OWNER, s.session_id, "END", at("09:45").toISOString());
      const done = await submitProgressAndReplan(repo, OWNER, { request_id: "req-del-rec-1", task_id: first.task_id, session_id: s.session_id, progress_percent: 70 }, at("09:46"));

      const err = await deleteCourse(repo, OWNER, course.course_id, at("09:47")).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CourseNotDeletableError);
      expect((err as CourseNotDeletableError).code).toBe("COURSE_HAS_RECORDS");

      expect(await repo.getCourse(OWNER, course.course_id)).toEqual(course);
      const detail = await getTaskDetail(repo, OWNER, first.task_id, at("09:47"));
      expect(detail.progress_records).toHaveLength(1);
      expect(detail.total_active_seconds).toBe(45 * 60);
      expect(detail.task.remaining_percent).toBe(30);
      expect((await repo.listScheduleBlocks(OWNER)).map((b) => b.block_id).sort()).toEqual(ids(done.schedule));
    });

    it("블록(계획)만 있는 과목 삭제는 409(COURSE_HAS_BLOCKS)이고 블록·배정이 그대로", async () => {
      const before = await repo.loadPlanData(OWNER);
      const err = await deleteCourse(repo, OWNER, course.course_id, at("00:00")).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CourseNotDeletableError);
      expect((err as CourseNotDeletableError).code).toBe("COURSE_HAS_BLOCKS");
      expect(await repo.loadPlanData(OWNER)).toEqual(before);
      expect((await repo.listScheduleBlocks(OWNER)).map((b) => b.block_id).sort()).toEqual(ids(initial));
    });

    it("다른 사용자의 과목은 수정·삭제 모두 404, 원래 데이터 그대로", async () => {
      await repo.ensureUser("other-web", "다른 사용자");
      const c2 = await addCourse("선형대수", false);
      await expect(updateCourseAndReplan(repo, "other-web", course.course_id, { exam_date: "2026-12-02" }, at("00:00"))).rejects.toBeInstanceOf(NotFoundError);
      await expect(deleteCourse(repo, "other-web", c2.course_id, at("00:00"))).rejects.toBeInstanceOf(NotFoundError);
      expect(await repo.listCourses(OWNER)).toEqual([course, c2]);
      expect((await repo.listScheduleBlocks(OWNER)).map((b) => b.block_id).sort()).toEqual(ids(initial));
    });

    it("학습범위가 없는 과목을 지우면 최초 계획을 만들 수 있다 (#77 보류 항목), 재계획 없이 기존 배정 ID 그대로", async () => {
      const scoped = await addCourse("선형대수", true);
      const empty = await addCourse("확률론", false);
      await expect(buildInitialPlan(repo, agent, OWNER, undefined, at("00:00"))).rejects.toThrow(/학습범위가 없는 과목/);

      const r = await deleteCourse(repo, OWNER, empty.course_id, at("00:00"));
      expect(r.course).toEqual(empty);
      expect(r.replanned).toBe(false);
      expect(ids(r.schedule)).toEqual(ids(initial));
      expect((await repo.listCourses(OWNER)).map((c) => c.course_id)).toEqual([course.course_id, scoped.course_id]);

      const v = await buildInitialPlan(repo, agent, OWNER, undefined, at("00:00"));
      expect(v.blocks.some((b) => b.task.course_id === scoped.course_id) || v.holds.some((h) => h.task.course_id === scoped.course_id)).toBe(true);
    });

    it("과목 수정과 재계획이 동시에 와도 배정은 한 벌이고 새 시험일 전", async () => {
      const [u] = await Promise.all([
        updateCourseAndReplan(repo, OWNER, course.course_id, { exam_date: "2026-12-02" }, at("00:00")),
        replan(repo, OWNER, at("00:00")),
      ]);
      expect(u.replanned).toBe(true);
      const blocks = await repo.listScheduleBlocks(OWNER);
      for (const b of blocks) expect(new Date(b.end).getTime()).toBeLessThanOrEqual(new Date("2026-12-02T00:00:00Z").getTime());
      const sequential = await replan(repo, OWNER, at("00:00"));
      const slots = (bs: { task_id: string; start: string; end: string }[]) => bs.map((b) => `${b.task_id}|${b.start}|${b.end}`).sort();
      expect(slots(blocks)).toEqual(slots(sequential.blocks));
    });

    it("재계획이 실패하면 과목 수정도 롤백된다", async () => {
      await expect(
        updateCourseAndReplan(failingReplanOnce(repo), OWNER, course.course_id, { exam_date: "2026-12-02" }, at("00:00")),
      ).rejects.toThrow("재계획 실패 주입");
      expect(await repo.getCourse(OWNER, course.course_id)).toEqual(course);
      expect((await repo.listScheduleBlocks(OWNER)).map((b) => b.block_id).sort()).toEqual(ids(initial));
    });
  });

  describe("자료 재제출 교체 (F02·F03, #83)", () => {
    const submit = (courseId: string, kind: "SYLLABUS" | "PSEUDO_SYLLABUS" | "RECALL_PROBLEM_LIST", a: SwanAgent = agent) =>
      submitExternalSource(repo, a, OWNER, { course_id: courseId, kind, text: `${kind} 텍스트 ...` });
    const newCourse = () => repo.createCourse(OWNER, { name: "선형대수", exam_date: "2026-12-18", priority_level: "NORMAL" });
    const sources = (courseId: string) => db.externalSource.count({ where: { course_id: courseId } });
    const scopeOf = async (courseId: string) => {
      const p = await repo.loadPlanData(OWNER);
      const chapters = p.chapters.filter((c) => c.course_id === courseId);
      const chapterIds = new Set(chapters.map((c) => c.chapter_id));
      const problemSets = p.problemSets.filter((x) => x.course_id === courseId);
      const setIds = new Set(problemSets.map((x) => x.problem_set_id));
      return { chapters, units: p.units.filter((u) => chapterIds.has(u.chapter_id)), problemSets, questions: p.questions.filter((q) => setIds.has(q.problem_set_id)) };
    };
    const unitIds = (us: { unit_id: string }[]) => us.map((u) => u.unit_id).sort();
    /** 호출 횟수를 세는 에이전트 */
    const counting = () => {
      const calls = { parseSyllabus: 0, parseProblemList: 0 };
      const a: SwanAgent = {
        ...agent,
        parseSyllabus: (...args) => (calls.parseSyllabus++, agent.parseSyllabus(...args)),
        parseProblemList: (...args) => (calls.parseProblemList++, agent.parseProblemList(...args)),
      };
      return { agent: a, calls };
    };
    /** 해석 단계(LLM)에서 멈춰 있는 에이전트: entered는 해석에 들어왔을 때, release로 계속 */
    const gated = (step: "parseSyllabus" | "parseProblemList") => {
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const enteredP = new Promise<void>((r) => (entered = r));
      const a: SwanAgent = {
        ...agent,
        [step]: async (...args: unknown[]) => {
          entered();
          await gate;
          return (agent[step] as (...x: unknown[]) => Promise<unknown>)(...args);
        },
      };
      return { agent: a, entered: enteredP, release };
    };

    it("같은 과목에 실라버스를 두 번 내도 단원이 한 벌만 남고 원문은 2건 남는다", async () => {
      const c2 = await newCourse();
      const first = await submit(c2.course_id, "SYLLABUS");
      expect(first.removed).toEqual({ chapters: 0, units: 0, problem_sets: 0, questions: 0 });
      const second = await submit(c2.course_id, "SYLLABUS");
      expect(second.removed).toEqual({ chapters: first.chapters!.length, units: first.units!.length, problem_sets: 0, questions: 0 });
      // 에이전트 맥락에서 옛 단원을 빼므로 순서가 이어 붙지 않고 1부터
      expect(second.units![0]!.display_order).toBe(1);
      const scope = await scopeOf(c2.course_id);
      expect(unitIds(scope.units)).toEqual(unitIds(second.units!));
      expect(scope.chapters.map((c) => c.chapter_id).sort()).toEqual(second.chapters!.map((c) => c.chapter_id).sort());
      expect(await sources(c2.course_id)).toBe(2);
      // 다른 과목(금융공학)은 그대로
      expect((await scopeOf(course.course_id)).units.length).toBeGreaterThan(0);
    });

    it("블록이 있는 과목에 다시 내면 409(COURSE_HAS_BLOCKS)이고 기존 데이터는 그대로다, 에이전트는 호출되지 않는다", async () => {
      const before = await repo.loadPlanData(OWNER);
      const srcBefore = await sources(course.course_id);
      const spy = counting();
      for (const kind of ["SYLLABUS", "PSEUDO_SYLLABUS", "RECALL_PROBLEM_LIST"] as const) {
        const err = await submit(course.course_id, kind, spy.agent).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(SourceNotReplaceableError);
        expect((err as SourceNotReplaceableError).code).toBe("COURSE_HAS_BLOCKS");
      }
      expect(spy.calls).toEqual({ parseSyllabus: 0, parseProblemList: 0 });
      expect(await repo.loadPlanData(OWNER)).toEqual(before);
      expect(await sources(course.course_id)).toBe(srcBefore);
      expect((await repo.listScheduleBlocks(OWNER)).map((b) => b.block_id).sort()).toEqual(initial.blocks.map((b) => b.block_id).sort());
    });

    it("실행 기록이 있는 과목에 다시 내면 409(COURSE_HAS_RECORDS)", async () => {
      await repo.submitProgress(OWNER, { request_id: "req-src-rec-1", task_id: initial.blocks[0]!.task_id, progress_percent: 10 });
      const err = await submit(course.course_id, "SYLLABUS").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SourceNotReplaceableError);
      expect((err as SourceNotReplaceableError).code).toBe("COURSE_HAS_RECORDS");
    });

    it("블록이 있는 과목에 문제 목록을 처음 내면 기존처럼 더해진다", async () => {
      const c2 = await newCourse();
      await submit(c2.course_id, "SYLLABUS");
      await buildInitialPlan(repo, agent, OWNER, [c2.course_id], at("00:00"));
      const r = await submit(c2.course_id, "RECALL_PROBLEM_LIST");
      expect(r.removed).toEqual({ chapters: 0, units: 0, problem_sets: 0, questions: 0 });
      expect((await scopeOf(c2.course_id)).questions).toHaveLength(r.questions!.length);
      expect(r.questions!.length).toBeGreaterThan(0);
    });

    it("에이전트 출력 검증 실패 시 이전 데이터가 그대로다, 원문은 남는다", async () => {
      const c2 = await newCourse();
      await submit(c2.course_id, "SYLLABUS");
      const before = await repo.loadPlanData(OWNER);
      const mock = createMockAgent();
      const broken = withValidation({
        ...mock,
        async parseSyllabus(...args) {
          const out = await mock.parseSyllabus(...args);
          return { ...out, units: out.units.map((u, i) => (i === 0 ? { ...u, chapter_id: "chapter_없음" } : u)) };
        },
      });
      await expect(submit(c2.course_id, "SYLLABUS", broken)).rejects.toBeInstanceOf(AgentOutputError);
      expect(await repo.loadPlanData(OWNER)).toEqual(before);
      // 원문은 LLM 전에 저장 (기존 동작)
      expect(await sources(c2.course_id)).toBe(2);
    });

    it("저장 직전 검증 실패 시 이전 데이터가 그대로다 (롤백)", async () => {
      const c2 = await newCourse();
      await submit(c2.course_id, "SYLLABUS");
      await submit(c2.course_id, "RECALL_PROBLEM_LIST");
      const before = await repo.loadPlanData(OWNER);
      // 검증 래퍼를 거치지 않는 에이전트가 다른 과목(금융공학)의 챕터를 냄
      const mock = createMockAgent();
      const raw: SwanAgent = {
        ...mock,
        async parseSyllabus(_course, kind, text, ctx) {
          return mock.parseSyllabus(course, kind, text, ctx);
        },
      };
      const err = await submit(c2.course_id, "SYLLABUS", raw).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PlanValidationError);
      expect((err as PlanValidationError).issues.some((i) => i.code === "CROSS_COURSE_REF")).toBe(true);
      expect(await repo.loadPlanData(OWNER)).toEqual(before);
    });

    it("실라버스를 다시 내면 문제 목록도 지워지고 경고로 알린다, 문제 목록을 다시 내면 새 단원에 연결된다", async () => {
      const c2 = await newCourse();
      await submit(c2.course_id, "SYLLABUS");
      const p1 = await submit(c2.course_id, "RECALL_PROBLEM_LIST");
      const s2 = await submit(c2.course_id, "PSEUDO_SYLLABUS");
      expect(s2.removed.problem_sets).toBe(1);
      expect(s2.removed.questions).toBe(p1.questions!.length);
      expect(s2.warnings).toContain(PROBLEM_LIST_REMOVED_WARNING);
      expect((await scopeOf(c2.course_id)).problemSets).toEqual([]);

      const p2 = await submit(c2.course_id, "RECALL_PROBLEM_LIST");
      expect(p2.removed).toEqual({ chapters: 0, units: 0, problem_sets: 0, questions: 0 });
      const newUnits = new Set(s2.units!.map((u) => u.unit_id));
      for (const q of (await scopeOf(c2.course_id)).questions) for (const u of q.unit_ids) expect(newUnits.has(u)).toBe(true);
      // 문제 목록 재제출은 문제 목록만 교체 (경고 없음, 단원 그대로)
      const p3 = await submit(c2.course_id, "RECALL_PROBLEM_LIST");
      expect(p3.removed).toMatchObject({ chapters: 0, units: 0, problem_sets: 1 });
      expect(p3.warnings).not.toContain(PROBLEM_LIST_REMOVED_WARNING);
      expect(unitIds((await scopeOf(c2.course_id)).units)).toEqual(unitIds(s2.units!));
    });

    it("챕터만 내는 에이전트(단원 0개) → 응답과 DB가 일치한다 (첫 제출, 교체 대상이 있는 경우)", async () => {
      const mock = createMockAgent();
      const chaptersOnly = withValidation({
        ...mock,
        async parseSyllabus(...args) {
          const out = await mock.parseSyllabus(...args);
          return { ...out, units: [] };
        },
      });
      const sameAsDb = async (courseId: string, r: Awaited<ReturnType<typeof submit>>) => {
        const scope = await scopeOf(courseId);
        expect(scope.chapters.map((c) => c.chapter_id).sort()).toEqual(r.chapters!.map((c) => c.chapter_id).sort());
        expect(unitIds(scope.units)).toEqual(unitIds(r.units!));
      };

      // 첫 제출: 지울 것이 없음 → 단원 없는 챕터가 그대로 저장, 빈 결과 경고 없음
      const c2 = await newCourse();
      const first = await submit(c2.course_id, "SYLLABUS", chaptersOnly);
      expect(first.chapters!.length).toBeGreaterThan(0);
      expect(first.units).toEqual([]);
      expect(first.removed).toEqual({ chapters: 0, units: 0, problem_sets: 0, questions: 0 });
      expect(first.warnings).not.toContain(EMPTY_RESULT_KEPT_WARNING);
      await sameAsDb(c2.course_id, first);

      // 교체 대상이 있음: 기존 실라버스+문제 목록을 챕터만으로 교체
      const c3 = await repo.createCourse(OWNER, { name: "확률론", exam_date: "2026-12-18", priority_level: "NORMAL" });
      const s1 = await submit(c3.course_id, "SYLLABUS");
      const p1 = await submit(c3.course_id, "RECALL_PROBLEM_LIST");
      const r = await submit(c3.course_id, "SYLLABUS", chaptersOnly);
      expect(r.removed).toEqual({ chapters: s1.chapters!.length, units: s1.units!.length, problem_sets: 1, questions: p1.questions!.length });
      expect(r.warnings).toContain(PROBLEM_LIST_REMOVED_WARNING);
      expect(r.warnings).not.toContain(EMPTY_RESULT_KEPT_WARNING);
      await sameAsDb(c3.course_id, r);
      expect((await scopeOf(c3.course_id)).problemSets).toEqual([]);
    });

    it("LLM 해석 중 최초 계획이 먼저 저장되면 409이고 단원은 그대로다 (#84 재확인)", async () => {
      const c2 = await newCourse();
      await submit(c2.course_id, "SYLLABUS");
      const before = await scopeOf(c2.course_id);
      const g = gated("parseSyllabus");
      const pending = submit(c2.course_id, "SYLLABUS", g.agent).catch((e: unknown) => e);
      await g.entered;
      await buildInitialPlan(repo, agent, OWNER, [c2.course_id], at("00:00"));
      g.release();
      const err = await pending;
      expect(err).toBeInstanceOf(SourceNotReplaceableError);
      expect((err as SourceNotReplaceableError).code).toBe("COURSE_HAS_BLOCKS");
      expect(await scopeOf(c2.course_id)).toEqual(before);
      // 사전 확인은 통과했으므로 원문은 남음 (기존 동작)
      expect(await sources(c2.course_id)).toBe(2);
    });

    it("같은 과목 실라버스 제출이 동시에 2번 와도 둘 다 성공하고 단원은 한 벌이다", async () => {
      const c2 = await newCourse();
      let arrived = 0;
      let open!: () => void;
      const allArrived = new Promise<void>((r) => (open = r));
      const barrier: SwanAgent = {
        ...agent,
        async parseSyllabus(...args) {
          if (++arrived === 2) open();
          await allArrived;
          return agent.parseSyllabus(...args);
        },
      };
      const results = await Promise.all([submit(c2.course_id, "SYLLABUS", barrier), submit(c2.course_id, "SYLLABUS", barrier)]);
      const final = unitIds((await scopeOf(c2.course_id)).units);
      expect(results.some((r) => JSON.stringify(unitIds(r.units!)) === JSON.stringify(final))).toBe(true);
      expect(final).toHaveLength(results[0]!.units!.length);
      // 한쪽은 더하기, 다른 쪽은 앞 결과를 교체
      expect(results.map((r) => r.removed.units).sort((a, b) => a - b)).toEqual([0, results[0]!.units!.length]);
      expect(await sources(c2.course_id)).toBe(2);
    });

    it("문제 목록 해석 중 실라버스가 교체되면 문제 목록은 422(PLAN_VALIDATION)로 저장되지 않는다", async () => {
      const c2 = await newCourse();
      await submit(c2.course_id, "SYLLABUS");
      const g = gated("parseProblemList");
      const pending = submit(c2.course_id, "RECALL_PROBLEM_LIST", g.agent).catch((e: unknown) => e);
      await g.entered;
      const s2 = await submit(c2.course_id, "SYLLABUS");
      g.release();
      expect(await pending).toBeInstanceOf(PlanValidationError);
      const scope = await scopeOf(c2.course_id);
      expect(scope.questions).toEqual([]);
      expect(unitIds(scope.units)).toEqual(unitIds(s2.units!));
    });
  });

  describe("실라버스 파일 업로드 (F02, #168)", () => {
    const pdf = { name: "강의계획서.pdf", mime_type: "application/pdf" as const, data: new TextEncoder().encode("%PDF-1.7 ...") };
    const newCourse = () => repo.createCourse(OWNER, { name: "인공지능", exam_date: "2026-12-18", priority_level: "NORMAL" });

    it("파일·시험범위를 readSyllabus로 넘기고 단원을 저장, warnings는 그대로, 원본은 메타데이터만", async () => {
      const c = await newCourse();
      const mock = createMockAgent();
      const calls: Parameters<SwanAgent["readSyllabus"]>[] = [];
      const a = withValidation({ ...mock, readSyllabus: (...args) => (calls.push(args), mock.readSyllabus(...args)) });

      const r = await submitSyllabusUpload(repo, a, OWNER, { course_id: c.course_id, files: [pdf], exam_scope: "기말고사" });
      expect(calls).toHaveLength(1);
      expect(calls[0]![0].course_id).toBe(c.course_id);
      expect(calls[0]![1]).toEqual({ files: [pdf], text: undefined, exam_scope: "기말고사" });
      expect(r.kind).toBe("SYLLABUS");
      expect(r.warnings).toEqual([expect.stringContaining("[mock]")]);
      const plan = await repo.loadPlanData(OWNER);
      const chapterIds = new Set(plan.chapters.filter((ch) => ch.course_id === c.course_id).map((ch) => ch.chapter_id));
      expect(plan.units.filter((u) => chapterIds.has(u.chapter_id)).map((u) => u.unit_id).sort()).toEqual(r.units!.map((u) => u.unit_id).sort());
      expect(r.units!.length).toBeGreaterThan(0);

      const src = await db.externalSource.findUniqueOrThrow({ where: { source_id: r.source_id }, include: { files: true } });
      expect(src).toMatchObject({ kind: "SYLLABUS", raw_text: null, exam_scope: "기말고사" });
      expect(src.files).toEqual([
        expect.objectContaining({ name: "강의계획서.pdf", mime_type: "application/pdf", size_bytes: pdf.data.byteLength, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }),
      ]);
    });

    it("텍스트로 낸 실라버스를 파일 업로드로 다시 내면 교체 (#83), 문제 목록이 지워지면 경고", async () => {
      const c = await newCourse();
      await submitExternalSource(repo, agent, OWNER, { course_id: c.course_id, kind: "SYLLABUS", text: "Ch.1 탐색 ..." });
      await submitExternalSource(repo, agent, OWNER, { course_id: c.course_id, kind: "RECALL_PROBLEM_LIST", text: "기출 1-3번" });
      const before = await repo.loadPlanData(OWNER);
      const oldUnits = before.units.filter((u) => before.chapters.some((ch) => ch.chapter_id === u.chapter_id && ch.course_id === c.course_id));

      const r = await submitSyllabusUpload(repo, agent, OWNER, { course_id: c.course_id, files: [pdf], text: "붙여넣은 계획서" });
      expect(r.removed.units).toBe(oldUnits.length);
      expect(r.removed.problem_sets).toBe(1);
      expect(r.warnings).toContain(PROBLEM_LIST_REMOVED_WARNING);
      const after = await repo.loadPlanData(OWNER);
      expect(after.units.some((u) => oldUnits.some((o) => o.unit_id === u.unit_id))).toBe(false);
    });

    it("에이전트가 입력을 거부하면(AgentInputError) 단원은 그대로, 원본 기록은 남음", async () => {
      const c = await newCourse();
      const tooMany = Array.from({ length: 6 }, (_, i) => ({ ...pdf, name: `${i}.pdf` }));
      await expect(submitSyllabusUpload(repo, agent, OWNER, { course_id: c.course_id, files: tooMany })).rejects.toBeInstanceOf(AgentInputError);
      expect((await repo.loadPlanData(OWNER)).chapters.some((ch) => ch.course_id === c.course_id)).toBe(false);
      expect(await db.externalSource.count({ where: { course_id: c.course_id } })).toBe(1);
    });
  });

  describe("추가 블록 요청 (F09, #82)", () => {
    const req = (request_id: string, text = "블랙-숄즈 인출 연습을 한 번 더 하고 싶어요", course_id?: string | null) => ({ request_id, text, course_id });
    const extra = (body: ReturnType<typeof req>, a: SwanAgent = agent, now = at("08:00"), r: Repository = repo, owner = OWNER) =>
      requestExtraBlocks(r, a, owner, body, now);
    const taskCount = async (owner = OWNER) => (await repo.loadPlanData(owner)).tasks.length;

    /** buildExtraTasks 호출 수를 세는 에이전트 */
    const countingExtra = (inner: SwanAgent = agent) => {
      const calls = { n: 0, courses: [] as string[][] };
      const a: SwanAgent = {
        ...inner,
        buildExtraTasks: (ctx, existing, text) => {
          calls.n++;
          calls.courses.push(ctx.courses.map((c) => c.course_id));
          return inner.buildExtraTasks(ctx, existing, text);
        },
      };
      return { agent: a, calls };
    };
    /** buildExtraTasks(LLM)에서 멈춰 있는 에이전트: entered는 들어왔을 때, release로 계속 */
    const gatedExtra = (inner: SwanAgent = agent) => {
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const enteredP = new Promise<void>((r) => (entered = r));
      const a: SwanAgent = {
        ...inner,
        async buildExtraTasks(...args) {
          entered();
          await gate;
          return inner.buildExtraTasks(...args);
        },
      };
      return { agent: a, entered: enteredP, release };
    };
    /** mock 결과를 바탕으로 같은 시리즈의 다음 차수 n개를 만드는 에이전트 (검증 래퍼 포함) */
    const manyTasksAgent = (n: number): SwanAgent => {
      const raw = createMockAgent();
      return withValidation({
        ...raw,
        async buildExtraTasks(ctx, existing, text) {
          const one = await raw.buildExtraTasks(ctx, existing, text);
          const base = one.tasks[0]!;
          const m = one.meta[0]!;
          const ids = Array.from({ length: n }, (_, i) => `${base.task_id}-${i}`);
          return {
            tasks: ids.map((task_id, i) => ({
              ...base,
              task_id,
              round_no: base.round_no + i,
              items: base.items.map((it) => ({ ...it, item_id: `${it.item_id}-${i}`, task_id })),
            })),
            meta: ids.map((task_id) => ({ ...m, task_id })),
          };
        },
      });
    };
    /** 래퍼를 거치는 에이전트 — inner의 buildExtraTasks만 바꿈 */
    const rawExtra = (fn: SwanAgent["buildExtraTasks"]): SwanAgent => withValidation({ ...createMockAgent(), buildExtraTasks: fn });

    it("언제든 추가 학습을 요청 — 새 블록이 GET /api/overview(getOverview)에 나오고 배정 또는 보류 후보로 나타난다, 배정은 60분 이하·지금 이후 가용시간 안", async () => {
      const now = at("08:00");
      const r = await extra(req("extra-req-0001"), agent, now);
      expect(r).toMatchObject({ request_id: "extra-req-0001", duplicate: false, message: null });
      expect(r.added).toHaveLength(1);
      const added = r.added[0]!;
      expect(added.task).toMatchObject({ tier: "EXTRA", activity: "RECALL", remaining_percent: 100, resume_note: null });
      expect(added.task.instruction_text).toContain("블랙-숄즈 인출 연습");
      // 가용시간(10시간)이 넉넉해 실제로 배치됨 — 아래 블록 검사가 빈 루프로 지나가지 않게 배정을 단언
      expect(added.placement).toBe("SCHEDULED");
      expect(added.blocks.length).toBeGreaterThan(0);

      const overview = await getOverview(repo, OWNER, now);
      const found = overview.courses.flatMap((c) => c.activities.flatMap((a) => a.tasks)).find((t) => t.task_id === added.task.task_id);
      expect(found).toBeDefined();
      expect(found!.future_block_count).toBeGreaterThan(0);
      expect(found!.hold).toBeNull();

      const windows = await repo.listAvailability(OWNER);
      for (const b of added.blocks) {
        expect(minutes(b)).toBeLessThanOrEqual(60);
        expect(new Date(b.start).getTime()).toBeGreaterThanOrEqual(now.getTime());
        expect(windows.some((w) => w.start <= b.start && b.end <= w.end)).toBe(true);
      }
      expect(blocksOf(r.schedule, added.task.task_id).map((b) => b.block_id)).toEqual(added.blocks.map((b) => b.block_id));
    });

    it("추가 요청 후에도 기존 블록의 잔여율·메모·실행 기록은 변하지 않는다", async () => {
      const first = initial.blocks[0]!;
      const s = await repo.startSession(OWNER, { task_id: first.task_id, block_id: first.block_id, at: at("09:00").toISOString() });
      await repo.applyTimerEvent(OWNER, s.session_id, "END", at("09:40").toISOString());
      await submitProgressAndReplan(
        repo,
        OWNER,
        { request_id: "req-before-extra", task_id: first.task_id, session_id: s.session_id, progress_percent: 70, note: "5번 다시" },
        at("09:41"),
      );
      const snapshot = async () => ({
        tasks: (await repo.loadPlanData(OWNER)).tasks,
        records: await repo.listProgressRecords(OWNER),
        totals: await repo.sessionTotals(OWNER),
        session: await repo.getSession(OWNER, s.session_id),
      });
      const before = await snapshot();
      const r = await extra(req("extra-req-0002"), agent, at("09:42"));
      const after = await snapshot();
      const newIds = new Set(r.added.map((a) => a.task.task_id));
      expect(after.tasks.filter((t) => !newIds.has(t.task_id))).toEqual(before.tasks);
      expect(after.tasks.find((t) => t.task_id === first.task_id)).toMatchObject({ remaining_percent: 30, resume_note: "5번 다시" });
      expect(after.records).toEqual(before.records);
      expect(after.totals).toEqual(before.totals);
      expect(after.session).toEqual(before.session);
    });

    it("같은 request_id 재전송은 에이전트를 다시 부르지 않고 처음 결과를 돌려준다", async () => {
      const spy = countingExtra();
      const first = await extra(req("extra-req-0003"), spy.agent);
      const count = await taskCount();
      const again = await extra(req("extra-req-0003"), spy.agent, at("08:05"));
      expect(spy.calls.n).toBe(1);
      expect(again.duplicate).toBe(true);
      expect(again.added.map((a) => a.task.task_id)).toEqual(first.added.map((a) => a.task.task_id));
      expect(await taskCount()).toBe(count);
    });

    it("처리 중 같은 request_id 재전송은 409(REQUEST_IN_PROGRESS)이고 에이전트는 한 번만 불린다", async () => {
      const spy = countingExtra();
      const g = gatedExtra(spy.agent);
      const pending = extra(req("extra-req-0004"), g.agent);
      await g.entered;
      await expect(extra(req("extra-req-0004"), spy.agent)).rejects.toBeInstanceOf(ExtraRequestInProgressError);
      g.release();
      const first = await pending;
      expect(first.duplicate).toBe(false);
      const third = await extra(req("extra-req-0004"), spy.agent);
      expect(third.duplicate).toBe(true);
      expect(third.added.map((a) => a.task.task_id)).toEqual(first.added.map((a) => a.task.task_id));
      expect(spy.calls.n).toBe(1);
    });

    it("같은 request_id에 다른 내용이면 409(REQUEST_ID_REUSED), 에이전트 호출 없음", async () => {
      const spy = countingExtra();
      await extra(req("extra-req-0005"), spy.agent);
      await expect(extra(req("extra-req-0005", "다른 요청"), spy.agent)).rejects.toBeInstanceOf(RequestIdReusedError);
      await expect(extra(req("extra-req-0005", undefined, course.course_id), spy.agent)).rejects.toBeInstanceOf(RequestIdReusedError);
      expect(spy.calls.n).toBe(1);
    });

    it("다른 사용자가 같은 request_id를 써도 각자 블록이 만들어진다", async () => {
      const OTHER = "owner-web-2";
      await repo.ensureUser(OTHER, "다른 사용자");
      const c = await repo.createCourse(OTHER, { name: "통계학", exam_date: "2026-12-20", priority_level: "NORMAL" });
      await submitExternalSource(repo, agent, OTHER, { course_id: c.course_id, kind: "SYLLABUS", text: "Ch.1 확률 ..." });
      await repo.replaceAvailability(OTHER, [{ start: "2026-12-01T09:00:00Z", end: "2026-12-01T13:00:00Z" }]);
      await buildInitialPlan(repo, agent, OTHER, undefined, at("00:00"));

      const spy = countingExtra();
      const mine = await extra(req("extra-req-shared"), spy.agent);
      const theirs = await extra(req("extra-req-shared"), spy.agent, at("08:00"), repo, OTHER);
      expect(spy.calls.n).toBe(2);
      expect([mine.duplicate, theirs.duplicate]).toEqual([false, false]);
      expect(theirs.added[0]!.task.course_id).toBe(c.course_id);
      expect(theirs.added[0]!.task.task_id).not.toBe(mine.added[0]!.task.task_id);
    });

    it("상한(10개)을 넘는 출력은 저장되지 않고 422(EXTRA_LIMIT), 같은 ID 재전송은 다시 시도한다, 10개는 저장된다", async () => {
      const count = await taskCount();
      const over = countingExtra(manyTasksAgent(EXTRA_MAX_NEW_TASKS + 1));
      const err = await extra(req("extra-req-0006"), over.agent).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ExtraRequestLimitError);
      expect(err).toMatchObject({ count: 11, max: 10 });
      expect(await taskCount()).toBe(count);
      expect(await repo.getExtraRequest(OWNER, "extra-req-0006")).toMatchObject({ status: "FAILED", error_code: "EXTRA_LIMIT", attempt: 1 });

      const ok = countingExtra(manyTasksAgent(EXTRA_MAX_NEW_TASKS));
      const r = await extra(req("extra-req-0006"), ok.agent);
      expect(r.added).toHaveLength(10);
      expect(await taskCount()).toBe(count + 10);
      expect(over.calls.n + ok.calls.n).toBe(2);
      expect(await repo.getExtraRequest(OWNER, "extra-req-0006")).toMatchObject({ status: "COMPLETED", attempt: 2, error_code: null });
    });

    it("에이전트 출력 검증 실패(AGENT_OUTPUT)는 저장되지 않고 FAILED로 남는다", async () => {
      const raw = createMockAgent();
      const notFresh = rawExtra(async (ctx, existing, text) => {
        const out = await raw.buildExtraTasks(ctx, existing, text);
        return { ...out, tasks: out.tasks.map((t) => ({ ...t, remaining_percent: 50 })) };
      });
      const count = await taskCount();
      await expect(extra(req("extra-req-0007"), notFresh)).rejects.toBeInstanceOf(AgentOutputError);
      expect(await taskCount()).toBe(count);
      expect(await repo.getExtraRequest(OWNER, "extra-req-0007")).toMatchObject({ status: "FAILED", error_code: "AGENT_OUTPUT", text: "블랙-숄즈 인출 연습을 한 번 더 하고 싶어요" });
    });

    it("에이전트가 빈 결과면 200 \"추가할 블록이 없습니다\", 재계획 없이 배정 ID 그대로, 재전송도 같은 응답·호출 없음", async () => {
      const spy = countingExtra(rawExtra(async () => ({ tasks: [], meta: [] })));
      const ids = (v: ScheduleView) => v.blocks.map((b) => b.block_id).sort();
      const before = await getScheduleView(repo, OWNER, at("08:00"));
      const r = await extra(req("extra-req-0008"), spy.agent);
      expect(r).toMatchObject({ duplicate: false, message: EXTRA_EMPTY_MESSAGE, added: [] });
      expect(ids(r.schedule)).toEqual(ids(before));
      const again = await extra(req("extra-req-0008"), spy.agent);
      expect(again).toMatchObject({ duplicate: true, message: EXTRA_EMPTY_MESSAGE, added: [] });
      expect(spy.calls.n).toBe(1);
      expect(await repo.getExtraRequest(OWNER, "extra-req-0008")).toMatchObject({ status: "COMPLETED", task_ids: [] });
    });

    it("자리가 없으면 새 블록은 보류 후보(NO_CAPACITY)가 되고 정상 응답이다", async () => {
      // 과목의 첫 학습을 모두 끝내 둬서 선행 미충족(단원 선행·#95·#139 과목 단계)이 아니라 용량 부족만 남게 함
      const plan = await repo.loadPlanData(OWNER);
      const learns = plan.tasks.filter((t) => t.course_id === course.course_id && t.activity === "LEARN");
      for (const [i, learn] of learns.entries()) {
        await submitProgressAndReplan(repo, OWNER, { request_id: `req-learn-done-${i}`, task_id: learn.task_id, progress_percent: 100 }, at("07:00"));
      }
      // 가용시간 20분: 새 블록(30분, #89로 10% 가산 없음)은 들어갈 수 없음
      await saveAvailabilityAndReplan(repo, OWNER, [{ start: "2026-12-01T09:00:00Z", end: "2026-12-01T09:20:00Z" }], at("07:30"));

      const r = await extra(req("extra-req-0009"));
      expect(r.added).toHaveLength(1);
      expect(r.added[0]).toMatchObject({ placement: "HELD", hold_reason: "NO_CAPACITY", blocks: [] });
      expect(r.schedule.holds.some((h) => h.task_id === r.added[0]!.task.task_id && h.reason === "NO_CAPACITY")).toBe(true);
    });

    it("course_id를 주면 에이전트에는 그 과목 맥락만 가고 새 블록도 그 과목이다", async () => {
      const c2 = await repo.createCourse(OWNER, { name: "선형대수", exam_date: "2026-12-18", priority_level: "NORMAL" });
      await submitExternalSource(repo, agent, OWNER, { course_id: c2.course_id, kind: "SYLLABUS", text: "Ch.1 벡터공간 ..." });
      await buildInitialPlan(repo, agent, OWNER, [c2.course_id], at("00:00"));

      const spy = countingExtra();
      const r = await extra(req("extra-req-0010", "벡터공간 인출 더", c2.course_id), spy.agent);
      expect(spy.calls.courses).toEqual([[c2.course_id]]);
      expect(r.added.map((a) => a.task.course_id)).toEqual([c2.course_id]);
      // course_id가 없으면 계획 있는 과목 전체가 맥락
      await extra(req("extra-req-0011"), spy.agent);
      expect(spy.calls.courses[1]!.sort()).toEqual([course.course_id, c2.course_id].sort());
    });

    it("다른 사용자·없는 과목이면 404, 최초 계획이 없는 과목이면 409 — 에이전트는 불리지 않고 기록도 생기지 않는다", async () => {
      const OTHER = "owner-web-3";
      await repo.ensureUser(OTHER, "다른 사용자");
      const theirs = await repo.createCourse(OTHER, { name: "통계학", exam_date: "2026-12-20", priority_level: "NORMAL" });
      const unplanned = await repo.createCourse(OWNER, { name: "선형대수", exam_date: "2026-12-18", priority_level: "NORMAL" });
      await submitExternalSource(repo, agent, OWNER, { course_id: unplanned.course_id, kind: "SYLLABUS", text: "Ch.1 벡터공간 ..." });

      const spy = countingExtra();
      await expect(extra(req("extra-req-0012", undefined, theirs.course_id), spy.agent)).rejects.toBeInstanceOf(NotFoundError);
      await expect(extra(req("extra-req-0013", undefined, "course_missing"), spy.agent)).rejects.toBeInstanceOf(NotFoundError);
      await expect(extra(req("extra-req-0014", undefined, unplanned.course_id), spy.agent)).rejects.toBeInstanceOf(ConflictError);
      // 계획 있는 과목이 하나도 없는 사용자
      await expect(extra(req("extra-req-0015"), spy.agent, at("08:00"), repo, OTHER)).rejects.toBeInstanceOf(ConflictError);
      expect(spy.calls.n).toBe(0);
      for (const id of ["extra-req-0012", "extra-req-0013", "extra-req-0014"]) expect(await repo.getExtraRequest(OWNER, id)).toBeNull();
      expect(await repo.getExtraRequest(OTHER, "extra-req-0015")).toBeNull();
    });

    it("저장 후 재계획이 실패하면 새 블록·완료 표시가 모두 롤백되고 FAILED, 같은 ID 재전송이 처음부터 성공한다 (에이전트 2회)", async () => {
      const spy = countingExtra();
      const count = await taskCount();
      const before = await getScheduleView(repo, OWNER, at("08:00"));
      await expect(extra(req("extra-req-0016"), spy.agent, at("08:00"), failingReplanOnce(repo))).rejects.toThrow("재계획 실패 주입");
      expect(await taskCount()).toBe(count);
      expect((await getScheduleView(repo, OWNER, at("08:00"))).blocks.map((b) => b.block_id)).toEqual(before.blocks.map((b) => b.block_id));
      expect(await repo.getExtraRequest(OWNER, "extra-req-0016")).toMatchObject({ status: "FAILED", error_code: "INTERNAL", task_ids: [], completed_at: null });

      const r = await extra(req("extra-req-0016"), spy.agent);
      expect(r.duplicate).toBe(false);
      expect(r.added).toHaveLength(1);
      expect(await taskCount()).toBe(count + 1);
      expect(spy.calls.n).toBe(2);
    });

    it("서로 다른 request_id 두 건이 동시에 오면 하나만 저장되고 다른 하나는 422(PLAN_VALIDATION), 그 ID 재전송은 다음 차수로 성공", async () => {
      // 먼저 한 번 추가해 시리즈를 만들어 둠 → 이후 요청은 같은 시리즈의 다음 차수를 만듦
      await extra(req("extra-req-base"));
      let arrived = 0;
      let open!: () => void;
      const allArrived = new Promise<void>((r) => (open = r));
      const barrier: SwanAgent = {
        ...agent,
        async buildExtraTasks(...args) {
          if (++arrived === 2) open();
          await allArrived;
          return agent.buildExtraTasks(...args);
        },
      };
      const results = await Promise.allSettled([extra(req("extra-req-A"), barrier), extra(req("extra-req-B"), barrier)]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const failedIdx = results.findIndex((r) => r.status === "rejected");
      expect((results[failedIdx] as PromiseRejectedResult).reason).toBeInstanceOf(PlanValidationError);
      const failedId = failedIdx === 0 ? "extra-req-A" : "extra-req-B";
      expect(await repo.getExtraRequest(OWNER, failedId)).toMatchObject({ status: "FAILED", error_code: "PLAN_VALIDATION" });

      const retry = await extra(req(failedId));
      expect(retry.added).toHaveLength(1);
      const plan = await repo.loadPlanData(OWNER);
      const series = plan.tasks.filter((t) => t.series_id === plan.tasks.find((x) => x.task_id === retry.added[0]!.task.task_id)!.series_id);
      expect(series.map((t) => t.round_no).sort((a, b) => a - b)).toEqual([1, 2, 3]);
    });

    it("LLM 처리 중 데모 초기화로 기록이 지워지면 409, 블록은 저장되지 않는다", async () => {
      const g = gatedExtra();
      const pending = extra(req("extra-req-0017"), g.agent).catch((e: unknown) => e);
      await g.entered;
      await repo.resetUserData(OWNER);
      g.release();
      const err = await pending;
      expect(err).toBeInstanceOf(ConflictError);
      expect((err as Error).message).toContain("지워졌습니다");
      expect(await taskCount()).toBe(0);
      expect(await repo.getExtraRequest(OWNER, "extra-req-0017")).toBeNull();
    });
  });

  describe("하루 정리 (F07·§4.7, #88)", () => {
    const NOW = at("11:30");
    const pastBlocks = () => initial.blocks.filter((b) => new Date(b.end).getTime() <= NOW.getTime());
    const remainingOf = async (taskId: string) => (await repo.loadPlanData(OWNER)).tasks.find((t) => t.task_id === taskId)!.remaining_percent;
    /** 잠금 안 replaceSchedule 호출 수를 세는 저장소 (재계획 횟수 확인) */
    const countingReplan = (base: Repository) => {
      const calls = { n: 0 };
      const wrapped: Repository = {
        ...base,
        runExclusive: (ownerId, fn, opts) =>
          base.runExclusive(
            ownerId,
            (r) =>
              fn({
                ...r,
                replaceSchedule: async (...args) => {
                  calls.n++;
                  return r.replaceSchedule(...args);
                },
              }),
            opts,
          ),
      };
      return { repo: wrapped, calls };
    };

    it("기록 없는 지난 배정은 UNRECORDED, 잔여율 그대로 — 앞으로의 배정은 review_status null", async () => {
      expect(pastBlocks().length).toBeGreaterThanOrEqual(2);
      const v = await getScheduleView(repo, OWNER, NOW);
      for (const b of v.blocks) expect(b.review_status).toBe(b.is_past ? "UNRECORDED" : null);
      expect(v.blocks.some((b) => !b.is_past)).toBe(true);
      for (const b of pastBlocks()) expect(await remainingOf(b.task_id)).toBe(100);
    });

    it("예정 시각이 지난 뒤 미수행을 확인 → 0% 확인 시 CONFIRMED_ZERO, 잔여율 유지된 채 재배치(완료로 바뀌지 않음), 과거 시간 구간에는 다시 배정되지 않음", async () => {
      const first = initial.blocks[0]!; // 12-01 09:00 시작
      const res = await submitDailyReview(repo, OWNER, { request_id: "review-zero-0001", items: [{ block_id: first.block_id, progress_percent: 0 }] }, NOW);
      expect(res.duplicate).toBe(false);
      expect(res.items).toEqual([
        expect.objectContaining({ block_id: first.block_id, task_id: first.task_id, review_status: "CONFIRMED_ZERO", record: expect.objectContaining({ progress_percent: 0, remaining_before: 100, remaining_after: 100 }) }),
      ]);
      expect(await remainingOf(first.task_id)).toBe(100);

      // 지난 배정은 그대로 남아 CONFIRMED_ZERO로 보임
      const kept = res.schedule.blocks.find((b) => b.block_id === first.block_id);
      expect(kept).toMatchObject({ is_past: true, review_status: "CONFIRMED_ZERO", task: { remaining_percent: 100, completion_percent: 0 } });
      // 앞으로의 배정은 모두 now 이후, 잔여 100 기준 분량(60분, #89로 10% 가산 없음)으로 다시 배치
      const future = res.schedule.blocks.filter((b) => !b.is_past);
      expect(future.length).toBeGreaterThan(0);
      for (const b of future) {
        expect(new Date(b.start).getTime()).toBeGreaterThanOrEqual(NOW.getTime());
        expect(b.review_status).toBeNull();
      }
      expect(blocksOf(res.schedule, first.task_id).filter((b) => !b.is_past).reduce((sum, b) => sum + minutes(b), 0)).toBe(60);
      // 정리하지 않은 다른 지난 배정은 여전히 UNRECORDED
      for (const b of res.schedule.blocks.filter((x) => x.is_past && x.block_id !== first.block_id)) expect(b.review_status).toBe("UNRECORDED");
      // 다시 조회해도 같음
      expect((await getScheduleView(repo, OWNER, NOW)).blocks.find((b) => b.block_id === first.block_id)?.review_status).toBe("CONFIRMED_ZERO");
    });

    it("타이머로 수행하고 응답한 지난 배정은 RECORDED", async () => {
      const first = initial.blocks[0]!;
      const s = await repo.startSession(OWNER, { task_id: first.task_id, block_id: first.block_id, at: at("09:00").toISOString() });
      await repo.applyTimerEvent(OWNER, s.session_id, "END", at("09:40").toISOString());
      const r = await submitProgressAndReplan(repo, OWNER, { request_id: "req-timer-rec1", task_id: first.task_id, session_id: s.session_id, progress_percent: 70 }, at("09:41"));
      expect(r.record.block_id).toBe(first.block_id);
      // 재계획이 세션을 끝낸 배정을 지금까지로 줄여 남김 → 지난 배정, 기록 있음
      expect(r.schedule.blocks.find((b) => b.block_id === first.block_id)).toMatchObject({ is_past: true, review_status: "RECORDED" });
      const later = await getScheduleView(repo, OWNER, NOW);
      expect(later.blocks.find((b) => b.block_id === first.block_id)?.review_status).toBe("RECORDED");
      // 이미 기록된 배정을 하루 정리로 다시 보내면 409, 이중 적용 없음
      await expect(
        submitDailyReview(repo, OWNER, { request_id: "review-again-01", items: [{ block_id: first.block_id, progress_percent: 70 }] }, NOW),
      ).rejects.toMatchObject({ code: "BLOCK_ALREADY_REVIEWED" });
      expect(await remainingOf(first.task_id)).toBe(30);
    });

    it("여러 건을 한 번에 정리해도 재계획은 한 번", async () => {
      const past = pastBlocks();
      const { repo: counted, calls } = countingReplan(repo);
      const res = await submitDailyReview(
        counted,
        OWNER,
        { request_id: "review-many-001", items: past.map((b, i) => ({ block_id: b.block_id, progress_percent: i === 0 ? 50 : 0 })) },
        NOW,
      );
      expect(calls.n).toBe(1);
      expect(res.items.map((i) => i.review_status)).toEqual(past.map((_, i) => (i === 0 ? "RECORDED" : "CONFIRMED_ZERO")));
      for (const b of res.schedule.blocks.filter((x) => x.is_past)) {
        expect(b.review_status).not.toBe("UNRECORDED");
      }
    });

    it("같은 request_id 재전송 → duplicate, 재계획 없음, 기록·잔여율 그대로", async () => {
      const first = initial.blocks[0]!;
      const body = { request_id: "review-dup-0001", items: [{ block_id: first.block_id, progress_percent: 70, note: "3번까지" }] };
      const a = await submitDailyReview(repo, OWNER, body, NOW);
      const { repo: counted, calls } = countingReplan(repo);
      const b = await submitDailyReview(counted, OWNER, body, at("11:35"));
      expect(a.duplicate).toBe(false);
      expect(b.duplicate).toBe(true);
      expect(calls.n).toBe(0);
      expect(b.items[0]!.record.record_id).toBe(a.items[0]!.record.record_id);
      expect(b.schedule.blocks.map((x) => x.block_id).sort()).toEqual(a.schedule.blocks.map((x) => x.block_id).sort());
      expect(await remainingOf(first.task_id)).toBe(30);
      expect(await repo.listProgressRecords(OWNER, first.task_id)).toHaveLength(1);
      await expect(submitDailyReview(repo, OWNER, { ...body, items: [{ ...body.items[0]!, progress_percent: 50 }] }, NOW)).rejects.toBeInstanceOf(RequestIdReusedError);
    });

    it("재계획이 실패하면 정리도 롤백되고 같은 request_id로 다시 보내면 적용된다", async () => {
      const first = initial.blocks[0]!;
      const body = { request_id: "review-fail-001", items: [{ block_id: first.block_id, progress_percent: 70 }] };
      await expect(submitDailyReview(failingReplanOnce(repo), OWNER, body, NOW)).rejects.toThrow("재계획 실패 주입");
      expect(await repo.listProgressRecords(OWNER)).toHaveLength(0);
      expect(await remainingOf(first.task_id)).toBe(100);
      expect((await getScheduleView(repo, OWNER, NOW)).blocks.find((b) => b.block_id === first.block_id)?.review_status).toBe("UNRECORDED");

      const again = await submitDailyReview(repo, OWNER, body, NOW);
      expect(again.duplicate).toBe(false);
      expect(await remainingOf(first.task_id)).toBe(30);
    });

    it("같은 정리 요청이 동시에 2번 와도 한 번만 적용된다", async () => {
      const body = { request_id: "review-race-001", items: pastBlocks().map((b) => ({ block_id: b.block_id, progress_percent: 40 })) };
      const results = await Promise.all([submitDailyReview(repo, OWNER, body, NOW), submitDailyReview(repo, OWNER, body, NOW)]);
      expect(results.map((r) => r.duplicate).sort()).toEqual([false, true]);
      expect(await repo.listProgressRecords(OWNER)).toHaveLength(body.items.length);
    });

    it("지난 과업의 기록만 누락 — 정리 전에는 UNRECORDED로만 보이고 0%로 확정되지 않는다 (시간이 지나 재계획해도 기록 없음)", async () => {
      const past = pastBlocks().map((b) => b.block_id);
      // 다음 날 재계획(§4.5 전날 미처리 과업 정리 트리거)해도 자동 0%가 생기지 않음
      const v = await replan(repo, OWNER, at("08:00", "02"));
      for (const id of past) expect(v.blocks.find((b) => b.block_id === id)?.review_status).toBe("UNRECORDED");
      const later = await getScheduleView(repo, OWNER, at("20:00", "03"));
      for (const id of past) expect(later.blocks.find((b) => b.block_id === id)?.review_status).toBe("UNRECORDED");
      expect(await repo.listProgressRecords(OWNER)).toHaveLength(0);
      for (const t of (await repo.loadPlanData(OWNER)).tasks) expect(t.remaining_percent).toBe(100);
    });

    it("완료된 과업이 있는 상태에서 정리·재계획 → 과거 기록(RECORDED)이 그대로 남는다", async () => {
      // 픽스처: 12-01 학습 블록들, 12-01 12:30~13:00·12-02 09:00~09:30은 둘로 나뉜 인출 블록 A (12-02 10:00 기준 모두 지난 배정)
      const NOW = at("10:00", "02");
      const past = initial.blocks.filter((b) => new Date(b.end).getTime() <= NOW.getTime());
      const done = past.find((b) => past.filter((x) => x.task_id === b.task_id).length >= 2);
      const sameTask = past.find((x) => x.task_id === done?.task_id && x.block_id !== done?.block_id);
      const target = past.find((x) => x.task_id !== done?.task_id);
      expect(done && sameTask && target).toBeTruthy();
      // A의 첫 배정은 타이머로 100% 완료 (응답은 지금 — 재계획이 지난 배정을 지우지 않음)
      const s = await repo.startSession(OWNER, { task_id: done!.task_id, block_id: done!.block_id, at: done!.start });
      await repo.applyTimerEvent(OWNER, s.session_id, "END", done!.end);
      await submitProgressAndReplan(repo, OWNER, { request_id: "req-done-full", task_id: done!.task_id, session_id: s.session_id, progress_percent: 100 }, NOW);
      // 같은 블록의 다른 지난 배정은 완료 블록이라 정리 대상이 아님 (409 TASK_COMPLETED), UNRECORDED로 정직하게 남음
      await expect(
        submitDailyReview(repo, OWNER, { request_id: "review-done-x01", items: [{ block_id: sameTask!.block_id, progress_percent: 0 }] }, NOW),
      ).rejects.toMatchObject({ code: "TASK_COMPLETED" });
      expect((await getScheduleView(repo, OWNER, NOW)).blocks.find((b) => b.block_id === sameTask!.block_id)).toMatchObject({
        review_status: "UNRECORDED",
        task: { remaining_percent: 0 },
      });

      const res = await submitDailyReview(repo, OWNER, { request_id: "review-done-001", items: [{ block_id: target!.block_id, progress_percent: 0 }] }, NOW);
      expect(res.schedule.blocks.find((b) => b.block_id === done!.block_id)).toMatchObject({ is_past: true, review_status: "RECORDED", task: { remaining_percent: 0 } });
      expect(res.schedule.blocks.find((b) => b.block_id === target!.block_id)?.review_status).toBe("CONFIRMED_ZERO");
      // 완료된 블록은 앞으로 다시 배정되지 않음
      expect(blocksOf(res.schedule, done!.task_id).filter((b) => !b.is_past)).toHaveLength(0);
      expect(await repo.listProgressRecords(OWNER, done!.task_id)).toHaveLength(1);
    });
  });

  describe("실제 완료 시각 (F07·F09, #96 · 설계 정리 D2)", () => {
    const learnTasks = async () => {
      const plan = await repo.loadPlanData(OWNER);
      return plan.tasks.filter((t) => t.activity === "LEARN");
    };
    const unitOf = (t: { items: { scope_ref: { kind: string; id: string } }[] }) => t.items.find((i) => i.scope_ref.kind === "UNIT")!.scope_ref.id;
    const earlier = (a: string, b: string) => (new Date(a).getTime() <= new Date(b).getTime() ? a : b);

    it("다른 시각에 완료한 두 과업을 재계획 입력에서 task 단위로 구분하고, 두 단원 모두 학습 완료로 본다", async () => {
      const [a, b] = await learnTasks();
      const ra = await submitProgressAndReplan(repo, OWNER, { request_id: "req-unit-a01", task_id: a!.task_id, progress_percent: 100 }, at("08:00"));
      const rb = await submitProgressAndReplan(repo, OWNER, { request_id: "req-unit-b01", task_id: b!.task_id, progress_percent: 100 }, at("08:30"));
      const { input } = await loadReplanInput(repo, OWNER, at("09:00"));
      // 세션·배정 없이 낸 응답 → 기록 시각
      expect(input.completedTaskEnds).toEqual({ [a!.task_id]: ra.record.created_at, [b!.task_id]: rb.record.created_at });
      expect(input.completedUnitIds).toEqual(expect.arrayContaining([unitOf(a!), unitOf(b!)]));
    });

    it("처음 블록을 70% 수행하고 종료·타이머만 끝낸 학습에는 완료 시각이 생기지 않는다", async () => {
      const [a, b] = await learnTasks();
      await submitProgressAndReplan(repo, OWNER, { request_id: "req-unit-p70", task_id: a!.task_id, progress_percent: 70 }, at("08:00"));
      const s = await repo.startSession(OWNER, { task_id: b!.task_id, at: at("08:10").toISOString() });
      await repo.applyTimerEvent(OWNER, s.session_id, "END", at("08:50").toISOString());
      const { input } = await loadReplanInput(repo, OWNER, at("09:00"));
      expect(input.completedTaskEnds).toEqual({});
      expect(input.completedUnitIds).toEqual([]);
    });

    it("타이머로 끝내고 100% 응답하면 세션 종료 시각이 완료 시각 (응답 시각과 다름)", async () => {
      const [a] = await learnTasks();
      const s = await repo.startSession(OWNER, { task_id: a!.task_id, at: at("08:00").toISOString() });
      await repo.applyTimerEvent(OWNER, s.session_id, "END", at("08:55").toISOString());
      await submitProgressAndReplan(repo, OWNER, { request_id: "req-unit-sess", task_id: a!.task_id, session_id: s.session_id, progress_percent: 100 }, at("09:00"));
      const { input } = await loadReplanInput(repo, OWNER, at("09:30"));
      expect(input.completedTaskEnds).toEqual({ [a!.task_id]: at("08:55").toISOString() });
    });

    it("같은 응답 재전송·나중 재계획 뒤 다시 조회해도 원래 완료 시각이 보존되고, 재계획 now로 바뀌지 않는다", async () => {
      const [a] = await learnTasks();
      const sub = { request_id: "req-unit-keep", task_id: a!.task_id, progress_percent: 100 };
      const first = await submitProgressAndReplan(repo, OWNER, sub, at("08:00"));
      const before = (await loadReplanInput(repo, OWNER, at("09:00"))).input.completedTaskEnds;
      expect((await submitProgressAndReplan(repo, OWNER, sub, at("12:00"))).duplicate).toBe(true);
      const later = at("09:00", "05");
      await replan(repo, OWNER, later);
      const { input } = await loadReplanInput(repo, OWNER, later);
      expect(input.completedTaskEnds).toEqual(before);
      expect(input.completedTaskEnds![a!.task_id]).toBe(first.record.created_at);
      expect(input.completedTaskEnds![a!.task_id]).not.toBe(later.toISOString());
    });

    it("하루 정리로 지난 배정을 100% 응답 → 배정 종료 시각(기록 시각보다 늦으면 기록 시각), 엔진 now가 아님, 재전송·재계획 뒤에도 그대로", async () => {
      const NOW = at("11:30");
      const first = initial.blocks[0]!; // 12-01 09:00~10:00 학습
      const req = { request_id: "review-unit-001", items: [{ block_id: first.block_id, progress_percent: 100 }] };
      const res = await submitDailyReview(repo, OWNER, req, NOW);
      const record = res.items[0]!.record;
      const { input } = await loadReplanInput(repo, OWNER, NOW);
      // 기록 created_at은 DB 시계(실제 현재 시각)라 픽스처 날짜(12월)보다 이를 수 있음 — 그때는 기록 시각. 배정 종료 경로는 db 테스트에서 확인
      expect(input.completedTaskEnds![first.task_id]).toBe(earlier(first.end, record.created_at));
      expect(input.completedTaskEnds![first.task_id]).not.toBe(NOW.toISOString());

      const later = at("09:00", "03");
      await replan(repo, OWNER, later);
      expect((await submitDailyReview(repo, OWNER, req, later)).duplicate).toBe(true);
      expect((await loadReplanInput(repo, OWNER, later)).input.completedTaskEnds).toEqual(input.completedTaskEnds);
    });

    it("복습(REVIEW)을 100% 수행하면 그 복습의 완료 시각은 생기지만 단원 학습 완료로는 보지 않는다", async () => {
      const plan = await repo.loadPlanData(OWNER);
      const rv = plan.tasks.find((t) => t.activity === "REVIEW")!;
      const done = await submitProgressAndReplan(repo, OWNER, { request_id: "req-unit-rev1", task_id: rv.task_id, progress_percent: 100 }, at("08:00"));
      const { input } = await loadReplanInput(repo, OWNER, at("09:00"));
      expect(input.completedTaskEnds).toEqual({ [rv.task_id]: done.record.created_at });
      expect(input.completedUnitIds).toEqual([]);
    });

    it("다른 Task가 실행 중이어도 완료 시각은 유지 (전체 plan.tasks 기준), 실행 중 Task는 inProgressTasks·busy로", async () => {
      const [a] = await learnTasks();
      const done = await submitProgressAndReplan(repo, OWNER, { request_id: "req-unit-run1", task_id: a!.task_id, progress_percent: 100 }, at("08:00"));
      const running = done.schedule.blocks.find((b) => !b.is_past && b.task_id !== a!.task_id)!;
      await repo.startSession(OWNER, { task_id: running.task_id, block_id: running.block_id, at: running.start });
      const { input } = await loadReplanInput(repo, OWNER, new Date(new Date(running.start).getTime() + 5 * 60000));
      expect(input.tasks.some((t) => t.task_id === running.task_id)).toBe(false);
      expect(input.inProgressTasks?.map((t) => t.task_id)).toEqual([running.task_id]);
      expect(input.busy?.map((b) => b.start)).toEqual([running.start]);
      expect(input.completedTaskEnds).toEqual({ [a!.task_id]: done.record.created_at });
    });

    it("추가 요청(F09)으로 같은 단원의 학습을 더해도 단원 완료는 그대로 (보강 학습)", async () => {
      const [a] = await learnTasks();
      const unit = unitOf(a!);
      const done = await submitProgressAndReplan(repo, OWNER, { request_id: "req-unit-sup1", task_id: a!.task_id, progress_percent: 100 }, at("08:00"));
      const raw = createMockAgent({ newId: (p) => `${p}_sup` });
      // 같은 단원의 새 시리즈 1회차 LEARN — 표시가 없으면 첫 학습 조각과 구분되지 않는 모양
      const learnAgent = withValidation({
        ...raw,
        async buildExtraTasks(ctx, existing, text) {
          const out = await raw.buildExtraTasks(ctx, existing, text);
          const t = out.tasks[0]!;
          return { ...out, tasks: [{ ...t, activity: "LEARN" as const, series_id: "series_sup", round_no: 1, required_unit_ids: [], items: [{ ...t.items[0]!, scope_ref: { kind: "UNIT" as const, id: unit } }] }] };
        },
      });
      const r = await requestExtraBlocks(repo, learnAgent, OWNER, { request_id: "extra-unit-sup1", text: "바이노미얼 모델 다시 공부", course_id: null }, at("08:30"));
      expect(r.added[0]!.task).toMatchObject({ activity: "LEARN", remaining_percent: 100 });

      const { input } = await loadReplanInput(repo, OWNER, at("09:00"));
      expect(input.completedUnitIds).toContain(unit);
      expect(input.completedTaskEnds).toEqual({ [a!.task_id]: done.record.created_at });
    });
  });

  describe("주간 가용시간 (F01, #92 · 설계 정리 D1)", () => {
    const NOW = new Date("2026-11-30T11:30:00.000Z"); // KST 11-30(월) 20:30
    const MON_19_22 = [{ weekday: "MON" as const, start: "19:00", end: "22:00" }];
    const EVERY_DAY_19_22 = (["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"] as const).map((weekday) => ({ weekday, start: "19:00", end: "22:00" }));
    const span = (w: { start: string; end: string }) => [w.start, w.end];
    const expectInside = (blocks: { start: string; end: string }[], windows: { start: string; end: string }[]) => {
      for (const b of blocks) {
        expect(windows.some((w) => new Date(b.start) >= new Date(w.start) && new Date(b.end) <= new Date(w.end))).toBe(true);
      }
    };

    it("월요일 19~22시 입력은 패턴 그대로 저장되고, 스케줄러가 시험일까지 각 월요일로 펼쳐 배정 — 지난 시간에는 새 배정 없음", async () => {
      const r = await saveWeeklyAvailabilityAndReplan(repo, OWNER, MON_19_22, NOW);
      expect(r.weekly).toEqual(MON_19_22);
      expect(await repo.listWeeklyAvailability(OWNER)).toEqual([{ weekday: 1, start_minute: 1140, end_minute: 1320 }]);
      // 요일 패턴을 저장하면 날짜 구간 입력은 비움 (둘 중 하나만)
      expect(await repo.listAvailability(OWNER)).toEqual([]);
      const expected = [
        ["2026-11-30T10:00:00.000Z", "2026-11-30T13:00:00.000Z"],
        ["2026-12-07T10:00:00.000Z", "2026-12-07T13:00:00.000Z"],
        ["2026-12-14T10:00:00.000Z", "2026-12-14T13:00:00.000Z"],
      ];
      expect(r.windows.map(span)).toEqual(expected);
      expect(r.schedule.windows).toEqual(r.windows);

      expect(r.schedule.blocks.length).toBeGreaterThan(0);
      expectInside(r.schedule.blocks, r.windows);
      for (const b of r.schedule.blocks) expect(new Date(b.start).getTime()).toBeGreaterThanOrEqual(NOW.getTime());
      // 오늘 구간은 일부 지났어도 쓰고, 첫 배정은 now부터
      expect(r.schedule.blocks[0]!.start).toBe(NOW.toISOString());
    });

    it("주간 입력으로 저장한 패턴으로 최초 계획도 만든다", async () => {
      const c2 = await repo.createCourse(OWNER, { name: "선형대수", exam_date: "2026-12-18", priority_level: "NORMAL" });
      await submitExternalSource(repo, agent, OWNER, { course_id: c2.course_id, kind: "SYLLABUS", text: "Ch.1 벡터공간 ..." });
      const saved = await saveWeeklyAvailabilityAndReplan(repo, OWNER, EVERY_DAY_19_22, NOW);

      const v = await buildInitialPlan(repo, agent, OWNER, [c2.course_id], NOW);
      const c2Blocks = v.blocks.filter((b) => b.task.course_id === c2.course_id);
      expect(c2Blocks.length).toBeGreaterThan(0);
      expectInside(v.blocks, saved.windows);
      for (const b of v.blocks) expect(new Date(b.start).getTime()).toBeGreaterThanOrEqual(NOW.getTime());
    });

    it("과목이 없을 때 저장한 패턴도, 나중에 과목을 추가하면 다시 보내지 않아도 새 시험일까지 펼쳐진다", async () => {
      const other = "owner-weekly-empty";
      await repo.ensureUser(other, "과목 없음");
      const r = await saveWeeklyAvailabilityAndReplan(repo, other, MON_19_22, NOW);
      expect(r.windows).toEqual([]); // 시험일이 없어 펼칠 기간이 없음
      expect(r.schedule.blocks).toHaveLength(0);

      await repo.createCourse(other, { name: "통계", exam_date: "2026-12-10", priority_level: "NORMAL" });
      const v = await getScheduleView(repo, other, NOW);
      expect(v.windows.map((w) => w.start)).toEqual(["2026-11-30T10:00:00.000Z", "2026-12-07T10:00:00.000Z"]);
    });

    it("시험 당일(12-20 KST)에는 배정이 없다 — 펼친 구간에는 시험 당일도 있지만 과목별 마감은 시험일 0시(KST)", async () => {
      const r = await saveWeeklyAvailabilityAndReplan(repo, OWNER, EVERY_DAY_19_22, NOW);
      const examDayStart = new Date("2026-12-19T15:00:00.000Z"); // 12-20 00:00 KST
      // 스케줄러는 어제(11-29)부터 마지막 시험일(12-20)까지 펼침
      expect(r.windows[0]!.start).toBe("2026-11-29T10:00:00.000Z");
      expect(r.windows.at(-1)!.end).toBe("2026-12-20T13:00:00.000Z");
      expect(r.schedule.blocks.length).toBeGreaterThan(0);
      for (const b of r.schedule.blocks) expect(new Date(b.end) <= examDayStart).toBe(true);
    });

    it("weekly: []는 가용시간을 비우고 앞으로의 배정은 보류 후보로 (보류 ≠ 삭제)", async () => {
      const r = await saveWeeklyAvailabilityAndReplan(repo, OWNER, [], NOW);
      expect(r.windows).toEqual([]);
      expect(await repo.listAvailability(OWNER)).toEqual([]);
      expect(await repo.listWeeklyAvailability(OWNER)).toEqual([]);
      expect(r.schedule.blocks).toHaveLength(0);
      expect(r.schedule.holds.length).toBeGreaterThan(0);
      expect((await repo.loadPlanData(OWNER)).tasks.length).toBeGreaterThan(0);
    });

    it("저장 후 재계획이 실패하면 요일 패턴도 날짜 구간도 바뀌지 않는다", async () => {
      const before = [await repo.listAvailability(OWNER), await repo.listWeeklyAvailability(OWNER)];
      await expect(saveWeeklyAvailabilityAndReplan(failingReplanOnce(repo), OWNER, MON_19_22, NOW)).rejects.toThrow("재계획 실패 주입");
      expect([await repo.listAvailability(OWNER), await repo.listWeeklyAvailability(OWNER)]).toEqual(before);
    });

    it("기존 날짜 구간 입력은 그대로 — 합치지 않고 저장, 저장하면 요일 패턴은 비움", async () => {
      await saveWeeklyAvailabilityAndReplan(repo, OWNER, MON_19_22, NOW);
      const windows = [
        { start: "2026-12-03T09:00:00Z", end: "2026-12-03T10:00:00Z" },
        { start: "2026-12-03T10:00:00Z", end: "2026-12-03T11:00:00Z" },
      ];
      const r = await saveAvailabilityAndReplan(repo, OWNER, windows, at("08:00"));
      expect(Object.keys(r).sort()).toEqual(["schedule", "windows"]);
      expect(r.windows.map(span)).toEqual([
        ["2026-12-03T09:00:00.000Z", "2026-12-03T10:00:00.000Z"],
        ["2026-12-03T10:00:00.000Z", "2026-12-03T11:00:00.000Z"],
      ]);
      expect(await repo.listWeeklyAvailability(OWNER)).toEqual([]);
      // 화면용 구간은 맞닿은 날짜 구간을 합쳐 보여 줌
      expect(r.schedule.windows.map(span)).toEqual([["2026-12-03T09:00:00.000Z", "2026-12-03T11:00:00.000Z"]]);
    });
  });

  describe("캘린더 일정 제외 (F01·F09, #93 · 설계 정리 D1)", () => {
    const NOW = new Date("2026-12-07T00:00:00.000Z"); // KST 12-07(월) 09:00
    /** 엔진이 실제로 쓰는 공부 가능 구간 = 가용 구간 − busy(실행 중 배정·캘린더 일정). 빼기는 스케줄러가 하므로 테스트에서만 계산 */
    const engineWindows = (input: { windows: { start: string; end: string }[]; busy?: { start: string; end: string }[] }) => {
      let free = input.windows.map((w) => [Date.parse(w.start), Date.parse(w.end)] as [number, number]);
      for (const b of input.busy ?? []) {
        const [bs, be] = [Date.parse(b.start), Date.parse(b.end)];
        free = free.flatMap(([s, e]) => (be <= s || bs >= e ? [[s, e]] : [...(bs > s ? [[s, bs]] : []), ...(be < e ? [[be, e]] : [])]) as [number, number][]);
      }
      return free.map(([s, e]) => [new Date(s).toISOString(), new Date(e).toISOString()]);
    };
    const MON_19_22 = [{ start: "2026-12-07T19:00:00+09:00", end: "2026-12-07T22:00:00+09:00" }];
    const span = (w: { start: string; end: string }) => [w.start, w.end];
    const overlaps = (a: { start: string; end: string }, b: { start: string; end: string }) =>
      new Date(a.start) < new Date(b.end) && new Date(b.start) < new Date(a.end);
    const futureBlocks = (v: ScheduleView) => v.blocks.filter((b) => !b.is_past);

    it("월요일 19~22시가 가능하고 20~21시에 일정이 있으면 일정이 busy로 전달돼 엔진에는 19~20시, 21~22시만 남고 배정도 일정과 겹치지 않는다", async () => {
      await saveAvailabilityAndReplan(repo, OWNER, MON_19_22, NOW);
      const meeting = { start: "2026-12-07T20:00:00+09:00", end: "2026-12-07T21:00:00+09:00" };
      const r = await saveCalendarBusyAndReplan(repo, OWNER, [meeting], NOW);
      expect(r.busy.map(span)).toEqual([["2026-12-07T11:00:00.000Z", "2026-12-07T12:00:00.000Z"]]);

      const { input } = await loadReplanInput(repo, OWNER, NOW);
      expect(input.busy?.map(span)).toEqual([["2026-12-07T11:00:00.000Z", "2026-12-07T12:00:00.000Z"]]);
      expect(engineWindows(input)).toEqual([
        ["2026-12-07T10:00:00.000Z", "2026-12-07T11:00:00.000Z"],
        ["2026-12-07T12:00:00.000Z", "2026-12-07T13:00:00.000Z"],
      ]);
      // 가용시간 자체는 그대로 (따로 저장)
      expect((await repo.listAvailability(OWNER)).map(span)).toEqual([["2026-12-07T10:00:00.000Z", "2026-12-07T13:00:00.000Z"]]);
      expect(futureBlocks(r.schedule).length).toBeGreaterThan(0);
      for (const b of futureBlocks(r.schedule)) expect(overlaps(b, meeting)).toBe(false);
    });

    it("캘린더의 해당 일정이 바뀌거나 취소되면 갱신된 가용구간이 재계획에 반영된다", async () => {
      await saveAvailabilityAndReplan(repo, OWNER, MON_19_22, NOW);
      await saveCalendarBusyAndReplan(repo, OWNER, [{ start: "2026-12-07T11:00:00Z", end: "2026-12-07T12:00:00Z" }], NOW);

      // 일정이 20:30~21:30으로 옮겨짐 → 다시 읽은 결과로 교체
      const moved = { start: "2026-12-07T11:30:00Z", end: "2026-12-07T12:30:00Z" };
      const r1 = await saveCalendarBusyAndReplan(repo, OWNER, [moved], NOW);
      expect(engineWindows((await loadReplanInput(repo, OWNER, NOW)).input)).toEqual([
        ["2026-12-07T10:00:00.000Z", "2026-12-07T11:30:00.000Z"],
        ["2026-12-07T12:30:00.000Z", "2026-12-07T13:00:00.000Z"],
      ]);
      for (const b of futureBlocks(r1.schedule)) expect(overlaps(b, moved)).toBe(false);
      expect(futureBlocks(r1.schedule).some((b) => b.start === "2026-12-07T10:00:00.000Z")).toBe(true);

      // 일정 취소 → 19~22시 전체가 다시 공부 가능, 20:30~21:30에도 배정
      const r2 = await saveCalendarBusyAndReplan(repo, OWNER, [], NOW);
      expect(r2.busy).toEqual([]);
      expect(engineWindows((await loadReplanInput(repo, OWNER, NOW)).input)).toEqual([["2026-12-07T10:00:00.000Z", "2026-12-07T13:00:00.000Z"]]);
      expect(futureBlocks(r2.schedule).some((b) => overlaps(b, moved))).toBe(true);
    });

    it("가용시간을 다시 입력해도 캘린더 일정은 유지되고, 겹치는·가용시간 밖 일정도 처리한다", async () => {
      await saveCalendarBusyAndReplan(
        repo,
        OWNER,
        [
          { start: "2026-12-07T10:30:00Z", end: "2026-12-07T11:30:00Z" },
          { start: "2026-12-07T11:00:00Z", end: "2026-12-07T11:45:00Z" }, // 앞 일정과 겹침
          { start: "2026-12-08T01:00:00Z", end: "2026-12-08T02:00:00Z" }, // 가용시간 밖
        ],
        NOW,
      );
      await saveAvailabilityAndReplan(repo, OWNER, MON_19_22, NOW);
      expect(await repo.listCalendarBusy(OWNER)).toHaveLength(3);
      expect(engineWindows((await loadReplanInput(repo, OWNER, NOW)).input)).toEqual([
        ["2026-12-07T10:00:00.000Z", "2026-12-07T10:30:00.000Z"],
        ["2026-12-07T11:45:00.000Z", "2026-12-07T13:00:00.000Z"],
      ]);
    });

    it("캘린더 일정은 소유자별이고, 재계획이 실패하면 바뀌지 않으며, 데모 초기화로 지워진다", async () => {
      const busy = [{ start: "2026-12-07T11:00:00Z", end: "2026-12-07T12:00:00Z" }];
      await saveCalendarBusyAndReplan(repo, OWNER, busy, NOW);
      await repo.ensureUser("other-web", "다른 사용자");
      expect(await repo.listCalendarBusy("other-web")).toEqual([]);

      await expect(saveCalendarBusyAndReplan(failingReplanOnce(repo), OWNER, [], NOW)).rejects.toThrow("재계획 실패 주입");
      expect((await repo.listCalendarBusy(OWNER)).map(span)).toEqual([["2026-12-07T11:00:00.000Z", "2026-12-07T12:00:00.000Z"]]);

      await repo.resetUserData(OWNER);
      expect(await repo.listCalendarBusy(OWNER)).toEqual([]);
    });
  });

  describe("핵심 충돌 선택 (F11·F09, #101)", () => {
    const CORE = "owner-core";
    const NOW = new Date("2026-12-03T00:00:00.000Z");
    const WINDOW = { start: "2026-12-03T10:00:00.000Z", end: "2026-12-03T10:30:00.000Z" }; // 30분 한 칸
    /** 과목마다 첫 단원의 핵심 학습 하나(27분 → 여유 포함 30분)만 만드는 에이전트 (검증 래퍼 포함) */
    const oneLearnAgent = () => {
      const raw = createMockAgent();
      return withValidation({
        ...raw,
        async buildInitialTasks(ctx, options) {
          const out = await raw.buildInitialTasks(ctx, options);
          const tasks = ctx.courses.map((c) => out.tasks.find((t) => t.course_id === c.course_id && t.activity === "LEARN")!);
          const ids = new Set(tasks.map((t) => t.task_id));
          return { tasks, meta: out.meta.filter((m) => ids.has(m.task_id)).map((m) => ({ ...m, estimated_minutes: 27 })) };
        },
      });
    };
    /** 중요도·시험일·회차·활동이 같은 두 과목의 핵심 학습이 30분 한 칸을 두고 경쟁하는 계획 */
    const setupTie = async () => {
      await repo.ensureUser(CORE, "충돌 테스트");
      for (const name of ["선형대수", "확률론"]) {
        const c = await repo.createCourse(CORE, { name, exam_date: "2026-12-12" });
        await submitExternalSource(repo, agent, CORE, { course_id: c.course_id, kind: "SYLLABUS", text: `${name} 실라버스` });
      }
      await repo.replaceAvailability(CORE, [WINDOW]);
      return buildInitialPlan(repo, oneLearnAgent(), CORE, undefined, NOW);
    };
    const slots = (blocks: { task_id: string; start: string; end: string }[]) => blocks.map((b) => [b.task_id, b.start, b.end]);
    /** 조회 결과의 배정·보류 목록이 그 안과 같은지 */
    const expectMatchesOption = (v: ScheduleView, option: NonNullable<ScheduleView["core_conflict"]>["options"][number]) => {
      expect(slots(v.blocks)).toEqual(slots(option.blocks));
      expect(v.holds.map((h) => [h.task_id, h.reason]).sort()).toEqual(option.holds.map((h) => [h.task_id, h.reason]).sort());
      expect(v.blocks.map((b) => b.task_id)).toEqual([option.keep_task_id]);
      expect(v.holds.map((h) => h.task_id)).toContain(option.hold_task_id);
    };

    it("최종 동률이면 두 안과 남길·보류할 과업을 보여 주고, 고르기 전에는 기본안(options[0])이 적용돼 있다", async () => {
      const v = await setupTie();
      const conflict = v.core_conflict!;
      expect(conflict).not.toBeNull();
      expect(conflict.chosen_task_id).toBeNull();
      expect(new Set(conflict.task_ids).size).toBe(2);
      expect(conflict.options.map((o) => o.keep_task_id)).toEqual(conflict.task_ids);
      expect(conflict.options.map((o) => o.hold_task_id)).toEqual([...conflict.task_ids].reverse());
      expect(conflict.options[0]!.task?.task_id).toBe(conflict.task_ids[0]);
      expectMatchesOption(v, conflict.options[0]!);
      // 조회(GET /api/schedule)에도 같은 충돌
      expect((await getScheduleView(repo, CORE, NOW)).core_conflict).toEqual(conflict);
    });

    it("같은 두 후보에서 A안을 선택하면 조회 결과의 배정·보류 목록이 A안과 일치한다", async () => {
      const conflict = (await setupTie()).core_conflict!;
      const a = conflict.options[0]!;
      const r = await chooseCoreConflictOption(repo, CORE, { conflict_id: conflict.conflict_id, keep_task_id: a.keep_task_id }, NOW);
      expect(r).toMatchObject({ conflict_id: conflict.conflict_id, keep_task_id: a.keep_task_id, applied: true });
      const v = await getScheduleView(repo, CORE, NOW);
      expectMatchesOption(v, a);
      expect(v.core_conflict).toMatchObject({ conflict_id: conflict.conflict_id, chosen_task_id: a.keep_task_id });
    });

    it("B안을 선택하면 B안이 반영되며, 보류된 원본 과업의 잔여율·메모가 유지된다 — 이후 재계획에도 선택 유지", async () => {
      const first = (await setupTie()).core_conflict!;
      const [incumbent, candidate] = first.task_ids;
      // 기본안에 배정된 과업을 절반 하고 메모를 남김 (16분이 돼도 30분짜리 상대와 한 칸에 함께 들어가지 못함)
      await submitProgressAndReplan(repo, CORE, { request_id: "req-core-half", task_id: incumbent, progress_percent: 50, note: "예제 3번부터" }, NOW);
      await updateTaskNote(repo, CORE, incumbent, { note: "예제 3번부터 다시" });
      const conflict = (await getScheduleView(repo, CORE, NOW)).core_conflict!;
      expect(conflict.conflict_id).toBe(first.conflict_id); // 같은 두 과업의 충돌이면 ID 유지
      const b = conflict.options.find((o) => o.keep_task_id === candidate)!;

      const r = await chooseCoreConflictOption(repo, CORE, { conflict_id: conflict.conflict_id, keep_task_id: candidate }, NOW);
      expect(r.applied).toBe(true);
      expectMatchesOption(r.schedule, b);
      expectMatchesOption(await getScheduleView(repo, CORE, NOW), b);
      const held = (await repo.loadPlanData(CORE)).tasks.find((t) => t.task_id === incumbent)!;
      expect(held).toMatchObject({ remaining_percent: 50, resume_note: "예제 3번부터 다시" });
      expect(r.schedule.holds.find((h) => h.task_id === incumbent)).toMatchObject({ reason: "NO_CAPACITY", task: { remaining_percent: 50, resume_note: "예제 3번부터 다시" } });

      // 다른 트리거로 다시 재계획해도 같은 충돌이면 고른 안 그대로
      const again = await replan(repo, CORE, NOW);
      expectMatchesOption(again, b);
      expect(again.core_conflict?.chosen_task_id).toBe(candidate);
    });

    it("같은 선택 재전송은 그대로 성공하고, 고른 뒤 다른 안으로 바꿀 수 있다", async () => {
      const conflict = (await setupTie()).core_conflict!;
      const [a, b] = conflict.options;
      const body = { conflict_id: conflict.conflict_id, keep_task_id: b!.keep_task_id };
      await chooseCoreConflictOption(repo, CORE, body, NOW);
      expect((await chooseCoreConflictOption(repo, CORE, body, NOW)).applied).toBe(true);
      expectMatchesOption(await getScheduleView(repo, CORE, NOW), b!);

      await chooseCoreConflictOption(repo, CORE, { conflict_id: conflict.conflict_id, keep_task_id: a!.keep_task_id }, NOW);
      expectMatchesOption(await getScheduleView(repo, CORE, NOW), a!);
    });

    it("지난 충돌·없는 충돌을 고르면 409 CONFLICT_STALE, 두 과업이 아닌 과업은 400 NOT_IN_CONFLICT — 아무것도 바뀌지 않음", async () => {
      const conflict = (await setupTie()).core_conflict!;
      const before = slots((await getScheduleView(repo, CORE, NOW)).blocks);
      await expect(chooseCoreConflictOption(repo, CORE, { conflict_id: "conflict_old", keep_task_id: conflict.task_ids[1] }, NOW)).rejects.toBeInstanceOf(
        CoreConflictStaleError,
      );
      await expect(chooseCoreConflictOption(repo, CORE, { conflict_id: conflict.conflict_id, keep_task_id: "task_other" }, NOW)).rejects.toBeInstanceOf(
        NotInConflictError,
      );
      expect(slots((await getScheduleView(repo, CORE, NOW)).blocks)).toEqual(before);

      // 가용시간이 늘어 두 과업 모두 들어가면 충돌이 사라지고, 옛 ID로 고르면 409
      const wide = await saveAvailabilityAndReplan(repo, CORE, [{ start: WINDOW.start, end: "2026-12-03T11:00:00.000Z" }], NOW);
      expect(wide.schedule.core_conflict).toBeNull();
      expect(new Set(wide.schedule.blocks.map((b) => b.task_id))).toEqual(new Set(conflict.task_ids));
      await expect(chooseCoreConflictOption(repo, CORE, { conflict_id: conflict.conflict_id, keep_task_id: conflict.task_ids[1] }, NOW)).rejects.toBeInstanceOf(
        CoreConflictStaleError,
      );
    });

    it("재계획이 실패하면 선택도 저장되지 않고, 데모 초기화는 충돌·선택을 지운다", async () => {
      const conflict = (await setupTie()).core_conflict!;
      const body = { conflict_id: conflict.conflict_id, keep_task_id: conflict.task_ids[1] };
      await expect(chooseCoreConflictOption(failingReplanOnce(repo), CORE, body, NOW)).rejects.toThrow("재계획 실패 주입");
      expect(await repo.getCoreConflictChoice(CORE, conflict.task_ids)).toBeNull();
      expect((await getScheduleView(repo, CORE, NOW)).core_conflict?.chosen_task_id).toBeNull();

      await chooseCoreConflictOption(repo, CORE, body, NOW);
      expect(await repo.getCoreConflictChoice(CORE, [...conflict.task_ids].reverse() as [string, string])).toMatchObject({ kept_task_id: conflict.task_ids[1] });
      await repo.resetUserData(CORE);
      expect(await repo.getCoreConflict(CORE)).toBeNull();
      expect(await repo.getCoreConflictChoice(CORE, conflict.task_ids)).toBeNull();
    });
  });

  describe("동시 요청 직렬화 (#84)", () => {
    type Slot = { task_id: string; start: string; end: string };
    const slotsOf = (blocks: Slot[]) => blocks.map((b) => `${b.task_id}|${b.start}|${b.end}`).sort();
    const expectNoOverlap = (blocks: Slot[]) => {
      const sorted = [...blocks].sort((a, b) => a.start.localeCompare(b.start));
      for (let i = 1; i < sorted.length; i++) expect(new Date(sorted[i]!.start) >= new Date(sorted[i - 1]!.end)).toBe(true);
    };

    /** n번의 buildInitialTasks 호출이 모두 도착할 때까지 붙잡아 두는 에이전트 → 모든 요청이 잠금 밖 사전 확인을 통과한 뒤 저장 단계에서 경합 */
    const barrierAgent = (n: number) => {
      let arrived = 0;
      let open!: () => void;
      const allArrived = new Promise<void>((resolve) => (open = resolve));
      const taskCounts: number[] = [];
      const wrapped: SwanAgent = {
        ...agent,
        async buildInitialTasks(ctx) {
          if (++arrived === n) open();
          await allArrived;
          const out = await agent.buildInitialTasks(ctx);
          taskCounts.push(out.tasks.length);
          return out;
        },
      };
      return { agent: wrapped, taskCounts };
    };

    const addSecondCourse = async () => {
      const c2 = await repo.createCourse(OWNER, { name: "선형대수", exam_date: "2026-12-18", priority_level: "NORMAL" });
      await submitExternalSource(repo, agent, OWNER, { course_id: c2.course_id, kind: "SYLLABUS", text: "Ch.1 벡터공간 ..." });
      return c2;
    };
    const tasksOfCourse = async (courseId: string) => (await repo.loadPlanData(OWNER)).tasks.filter((t) => t.course_id === courseId);

    it("동시 재계획 3회 → 모두 성공, 배정 한 벌·겹침 없음, 보류 후보 충돌(500) 없음 (#68)", async () => {
      // 가용시간을 줄여 보류 후보가 여럿 생기게 함 (수정 전에는 hold_candidate_pkey P2002가 재현되던 조건)
      await repo.replaceAvailability(OWNER, [{ start: "2026-12-01T09:00:00Z", end: "2026-12-01T10:00:00Z" }]);
      const results = await Promise.allSettled([replan(repo, OWNER, at("08:00")), replan(repo, OWNER, at("08:00")), replan(repo, OWNER, at("08:00"))]);
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);

      const blocks = await repo.listScheduleBlocks(OWNER);
      const holds = await repo.listHoldCandidates(OWNER);
      expect(holds.length).toBeGreaterThan(0);
      expect(new Set(holds.map((h) => h.task_id)).size).toBe(holds.length);
      expectNoOverlap(blocks);

      // 이어서 순차로 한 번 더 한 결과와 같음 (배정 한 벌)
      const sequential = await replan(repo, OWNER, at("08:00"));
      expect(slotsOf(blocks)).toEqual(slotsOf(sequential.blocks));
      expect(blocks).toHaveLength(sequential.blocks.length);
    });

    it("수행률 기록과 가용시간 변경이 동시에 와도 둘 다 반영된 배정 한 벌 (#68)", async () => {
      const taskId = initial.blocks[0]!.task_id;
      const windows = [{ start: "2026-12-02T09:00:00Z", end: "2026-12-02T12:00:00Z" }];
      await Promise.all([
        submitProgressAndReplan(repo, OWNER, { request_id: "req-race-0001", task_id: taskId, progress_percent: 100 }, at("08:00")),
        saveAvailabilityAndReplan(repo, OWNER, windows, at("08:00")),
      ]);
      const blocks = await repo.listScheduleBlocks(OWNER);
      expect(blocks.length).toBeGreaterThan(0);
      expect(blocks.filter((b) => b.task_id === taskId)).toHaveLength(0);
      expectNoOverlap(blocks);
      for (const b of blocks) {
        expect(new Date(b.start) >= new Date(windows[0]!.start)).toBe(true);
        expect(new Date(b.end) <= new Date(windows[0]!.end)).toBe(true);
      }
      expect(slotsOf(blocks)).toEqual(slotsOf((await replan(repo, OWNER, at("08:00"))).blocks));
    });

    it("최초 계획 요청이 동시에 2번 오면 블록은 한 벌, 두 번째는 ConflictError (#71)", async () => {
      const c2 = await addSecondCourse();
      const barrier = barrierAgent(2);
      const results = await Promise.allSettled([
        buildInitialPlan(repo, barrier.agent, OWNER, [c2.course_id], at("00:00")),
        buildInitialPlan(repo, barrier.agent, OWNER, [c2.course_id], at("00:00")),
      ]);
      // LLM(에이전트)은 잠금 밖이라 두 요청 모두 호출됨, 저장은 한 번만
      expect(barrier.taskCounts).toHaveLength(2);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rejected = results.filter((r) => r.status === "rejected");
      expect(rejected).toHaveLength(1);
      expect(rejected[0]!.reason).toBeInstanceOf(ConflictError);
      expect(await tasksOfCourse(c2.course_id)).toHaveLength(barrier.taskCounts[0]!);
    });

    it("최초 계획 저장 후 재계획이 실패하면 블록도 저장되지 않아 다시 요청할 수 있다 (#71)", async () => {
      const c2 = await addSecondCourse();
      await expect(buildInitialPlan(failingReplanOnce(repo), agent, OWNER, [c2.course_id], at("00:00"))).rejects.toThrow("재계획 실패 주입");
      expect(await tasksOfCourse(c2.course_id)).toHaveLength(0);

      const v = await buildInitialPlan(repo, agent, OWNER, [c2.course_id], at("00:00"));
      expect((await tasksOfCourse(c2.course_id)).length).toBeGreaterThan(0);
      expect(v.blocks.some((b) => b.task.course_id === c2.course_id)).toBe(true);
    });

    it("수행률 저장 후 재계획만 실패해도 같은 request_id 재전송이 재계획까지 한다 (#74)", async () => {
      const taskId = initial.blocks[0]!.task_id;
      const sub = { request_id: "req-74-retry", task_id: taskId, progress_percent: 100 };
      await expect(submitProgressAndReplan(failingReplanOnce(repo), OWNER, sub, at("08:00"))).rejects.toThrow("재계획 실패 주입");
      // 수행률은 확정됐지만 배정은 옛 그대로 (완료한 블록이 앞으로 배정에 남아 있음)
      expect((await repo.loadPlanData(OWNER)).tasks.find((t) => t.task_id === taskId)?.remaining_percent).toBe(0);
      expect(await repo.listProgressRecords(OWNER, taskId)).toHaveLength(1);
      expect((await repo.listScheduleBlocks(OWNER)).filter((b) => b.task_id === taskId).length).toBeGreaterThan(0);

      const again = await submitProgressAndReplan(repo, OWNER, sub, at("08:01"));
      expect(again.duplicate).toBe(true);
      expect(blocksOf(again.schedule, taskId)).toHaveLength(0);
      expect((await repo.listScheduleBlocks(OWNER)).filter((b) => b.task_id === taskId)).toHaveLength(0);
      expect(await repo.listProgressRecords(OWNER, taskId)).toHaveLength(1);
    });

    it("가용시간 저장 후 재계획이 실패하면 가용시간도 바뀌지 않는다", async () => {
      const before = await repo.listAvailability(OWNER);
      await expect(
        saveAvailabilityAndReplan(failingReplanOnce(repo), OWNER, [{ start: "2026-12-03T09:00:00Z", end: "2026-12-03T10:00:00Z" }], at("08:00")),
      ).rejects.toThrow("재계획 실패 주입");
      expect(await repo.listAvailability(OWNER)).toEqual(before);
      expect(before).toHaveLength(2);
    });
  });
});

describe("메모 수정 요청 스키마 (ResumeNoteUpdate)", () => {
  it("2,000자 통과, 2,001자 거부, null 허용", () => {
    expect(ResumeNoteUpdate.safeParse({ note: "가".repeat(2000) }).success).toBe(true);
    expect(ResumeNoteUpdate.safeParse({ note: "가".repeat(2001) }).success).toBe(false);
    expect(ResumeNoteUpdate.safeParse({ note: null }).success).toBe(true);
    expect(ResumeNoteUpdate.safeParse({ note: "" }).success).toBe(true);
  });

  it("note 누락(빈 본문 포함)·숫자·다른 키(progress_percent)는 거부", () => {
    expect(ResumeNoteUpdate.safeParse({}).success).toBe(false);
    expect(ResumeNoteUpdate.safeParse({ note: 3 }).success).toBe(false);
    expect(ResumeNoteUpdate.safeParse({ note: "메모", progress_percent: 70 }).success).toBe(false);
  });
});
