/**
 * 계획·재계획·수행률 서비스 테스트 — 테스트용 DB(TEST_DATABASE_URL), mock 에이전트(검증 래퍼 포함).
 * 명세 §10.2 사례를 이름에 그대로 씁니다. 마이그레이션은 packages/db의 global setup이 적용합니다.
 */
import { AgentOutputError, createMockAgent, type SwanAgent, withValidation } from "@swan/agent";
import type { Course } from "@swan/contracts";
import {
  ConflictError,
  CourseNotDeletableError,
  createPrismaClient,
  createRepository,
  NotFoundError,
  PlanValidationError,
  type Repository,
  ResumeNoteUpdate,
  SourceNotReplaceableError,
} from "@swan/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  buildInitialPlan,
  deleteCourse,
  EMPTY_RESULT_KEPT_WARNING,
  getOverview,
  getScheduleView,
  getTaskDetail,
  PROBLEM_LIST_REMOVED_WARNING,
  replan,
  saveAvailabilityAndReplan,
  submitExternalSource,
  submitProgressAndReplan,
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

  it("처음 블록을 70% 수행하고 종료 → 잔여 100→30, 메모 유지, 실제시간은 따로, 같은 블록이 줄어든 시간으로 재배치", async () => {
    const first = initial.blocks[0]!;
    const taskId = first.task_id;
    const before = blocksOf(initial, taskId).reduce((s, b) => s + minutes(b), 0);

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

    // 재계획: 같은 task_id가 잔여 예상시간(구현 가정: 60분 × 30% = 18분, 스케줄러 여유 10% → 20분)으로 다시 배치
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
    expect(blocksOf(r.schedule, first.task_id).filter((b) => !b.is_past).reduce((s, b) => s + minutes(b), 0)).toBe(66);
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
      // 12-02 가용시간에 있던 배정은 새 시험일 뒤라 빠지고, 넣지 못한 블록은 보류 후보(용량 부족)
      expect(initial.blocks.some((b) => b.start >= "2026-12-02")).toBe(true);
      expect(r.schedule.holds.length).toBeGreaterThan(0);
      for (const h of r.schedule.holds) expect(h.reason).toBe("NO_CAPACITY");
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
