/**
 * 사용자 단위 쓰기 직렬화(runExclusive, #84) 테스트 — 테스트용 DB(TEST_DATABASE_URL) 사용.
 *
 * 결정성: 잠금 대기를 sleep으로 추측하지 않고 pg_locks에서 대기자 수를 확인(waitForLockWaiters)하고,
 * 잠금을 쥔 상태는 게이트(deferred)로 만듭니다.
 */
import type { Course, Task } from "@swan/contracts";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  ConflictError,
  CourseNotDeletableError,
  createRepository,
  LockTimeoutError,
  NotFoundError,
  type PlanAdditions,
  PlanValidationError,
  RepositoryError,
  SourceNotReplaceableError,
} from "../src/repository";
import { createTestDb, deferred, testDbUrl, truncateAll, waitForLockWaiters } from "./helpers";

const OWNER = "owner-lock-a";
const OTHER = "owner-lock-b";

describe.skipIf(!testDbUrl)("runExclusive — 사용자 단위 직렬화 (테스트 DB)", () => {
  const db = createTestDb();
  const repo = createRepository(db);
  let course: Course;

  afterAll(() => db.$disconnect());

  beforeEach(async () => {
    await truncateAll(db);
    await repo.ensureUser(OWNER, "A");
    await repo.ensureUser(OTHER, "B");
    course = await repo.createCourse(OWNER, { name: "금융공학", exam_date: "2026-12-10", priority_level: "HIGH" });
  });

  const task = (id: string): Task => ({
    task_id: id,
    series_id: `s-${id}`,
    course_id: course.course_id,
    activity: "LEARN",
    round_no: 1,
    tier: "CORE",
    required_unit_ids: [],
    review_anchor_task_id: null,
    remaining_percent: 100,
    resume_note: null,
    items: [{ item_id: `i-${id}`, task_id: id, scope_ref: { kind: "UNIT", id: "u1" }, order: 0 }],
  });

  const plan = (): PlanAdditions => ({
    chapters: [{ chapter_id: "ch1", course_id: course.course_id, name: "Ch.3 파생상품" }],
    units: [{ unit_id: "u1", chapter_id: "ch1", name: "바이노미얼 모델", display_order: 1 }],
    tasks: [task("t1")],
    taskMeta: [{ task_id: "t1", estimated_minutes: 60, instruction_text: "학습" }],
  });

  const block = { task_id: "t1", start: "2026-12-01T09:00:00Z", end: "2026-12-01T10:00:00Z", split_index: 0 };
  const window = { start: "2026-12-01T09:00:00Z", end: "2026-12-01T12:00:00Z" };

  /** OWNER 잠금을 잡고 gate가 풀릴 때까지 쥐고 있는 요청. entered는 잠금 안에 들어왔을 때 풀림 */
  const holdLock = (ownerId = OWNER) => {
    const gate = deferred();
    const entered = deferred();
    const done = repo.runExclusive(ownerId, async () => {
      entered.resolve();
      await gate.promise;
    });
    return { release: () => gate.resolve(), entered: entered.promise, done };
  };

  it("runExclusive: 같은 사용자의 두 번째 요청은 첫 요청이 커밋될 때까지 잠금에서 기다린다", async () => {
    const order: string[] = [];
    const gate = deferred();
    const entered = deferred();
    const a = repo.runExclusive(OWNER, async (r) => {
      order.push("A시작");
      entered.resolve();
      await gate.promise;
      await r.savePlanAdditions(OWNER, plan());
      order.push("A끝");
    });
    await entered.promise;
    const b = repo.runExclusive(OWNER, async (r) => {
      order.push("B시작");
      // 앞 요청이 커밋한 내용을 잠금을 얻은 뒤 바로 봄 (READ COMMITTED)
      const seen = (await r.loadPlanData(OWNER)).tasks.map((t) => t.task_id);
      order.push("B끝");
      return seen;
    });
    await waitForLockWaiters(db, 1);
    expect(order).toEqual(["A시작"]);
    gate.resolve();
    await a;
    expect(await b).toEqual(["t1"]);
    expect(order).toEqual(["A시작", "A끝", "B시작", "B끝"]);
  });

  it("runExclusive: 다른 사용자는 서로 기다리지 않는다", async () => {
    const held = holdLock(OWNER);
    await held.entered;
    await expect(repo.runExclusive(OTHER, async () => "B 완료")).resolves.toBe("B 완료");
    await expect(repo.replaceAvailability(OTHER, [window])).resolves.toHaveLength(1);
    held.release();
    await held.done;
  });

  it("runExclusive: fn이 실패하면 안에서 쓴 것은 모두 롤백되고 잠금은 풀린다", async () => {
    await expect(
      repo.runExclusive(OWNER, async (r) => {
        await r.savePlanAdditions(OWNER, plan());
        await r.replaceAvailability(OWNER, [window]);
        throw new Error("일부러 실패");
      }),
    ).rejects.toThrow("일부러 실패");
    expect((await repo.loadPlanData(OWNER)).tasks).toEqual([]);
    expect(await repo.listAvailability(OWNER)).toEqual([]);
    // 잠금이 풀렸으므로 바로 다시 잡힘 (짧은 대기 상한으로도 성공)
    await expect(repo.runExclusive(OWNER, async () => "ok", { lockTimeoutMs: 200 })).resolves.toBe("ok");
  });

  it("runExclusive: 잠금 안 저장소는 같은 트랜잭션을 쓴다 (중첩 $transaction 없이 savePlanAdditions·replaceSchedule·submitProgress 호출 가능)", async () => {
    const result = await repo.runExclusive(OWNER, async (r) => {
      expect(r.lockedOwnerId).toBe(OWNER);
      await r.savePlanAdditions(OWNER, plan());
      await r.replaceAvailability(OWNER, [window]);
      const saved = await r.replaceSchedule(OWNER, { now: "2026-12-01T00:00:00Z", blocks: [block], holds: [] });
      const progress = await r.submitProgress(OWNER, { request_id: "req-lock-0001", task_id: "t1", progress_percent: 40 });
      // 같은 트랜잭션이라 커밋 전에도 잠금 안 조회에서 보임
      expect((await r.loadPlanData(OWNER)).tasks[0]?.remaining_percent).toBe(60);
      expect(await r.listScheduleBlocks(OWNER)).toHaveLength(1);
      return { saved, progress };
    });
    expect(result.saved.blocks).toHaveLength(1);
    expect(result.progress.duplicate).toBe(false);
    expect((await repo.loadPlanData(OWNER)).tasks[0]?.remaining_percent).toBe(60);
    expect(await repo.listAvailability(OWNER)).toHaveLength(1);
    expect(await repo.listProgressRecords(OWNER)).toHaveLength(1);
  });

  it("runExclusive: 잠금 대기가 lockTimeoutMs를 넘으면 LockTimeoutError(ConflictError, 409)", async () => {
    const held = holdLock();
    await held.entered;
    const err = await repo.runExclusive(OWNER, async () => "들어오면 안 됨", { lockTimeoutMs: 200 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LockTimeoutError);
    expect(err).toBeInstanceOf(ConflictError);
    held.release();
    await held.done;
  });

  it("runExclusive: 잠금 안에서 바깥 저장소로 다시 잠그면 즉시 RepositoryError (자기 교착 방지), 조회도 마찬가지", async () => {
    await repo.savePlanAdditions(OWNER, plan());
    const started = Date.now();
    await repo.runExclusive(OWNER, async () => {
      await expect(repo.replaceSchedule(OWNER, { now: "2026-12-01T00:00:00Z", blocks: [block], holds: [] })).rejects.toBeInstanceOf(RepositoryError);
      await expect(repo.runExclusive(OWNER, async () => "중첩")).rejects.toBeInstanceOf(RepositoryError);
      await expect(repo.listScheduleBlocks(OWNER)).rejects.toBeInstanceOf(RepositoryError);
      await expect(repo.loadPlanData(OWNER)).rejects.toBeInstanceOf(RepositoryError);
    });
    // 잠금 대기(5초)까지 가지 않고 바로 알림
    expect(Date.now() - started).toBeLessThan(DEFAULT_WAIT_BOUND_MS);
    // 잠금 밖으로 나오면 바깥 저장소는 정상
    expect(await repo.listScheduleBlocks(OWNER)).toEqual([]);
  });

  it("runExclusive: 잠금 안에서 다른 사용자의 쓰기는 거부한다", async () => {
    await repo.runExclusive(OWNER, async (r) => {
      await expect(r.replaceAvailability(OTHER, [window])).rejects.toBeInstanceOf(RepositoryError);
    });
    expect(await repo.listAvailability(OTHER)).toEqual([]);
  });

  it("저장소 쓰기 메서드는 단독 호출 때도 소유자 잠금을 잡는다", async () => {
    await repo.savePlanAdditions(OWNER, plan());
    const held = holdLock();
    await held.entered;
    let finished = false;
    const write = repo.replaceSchedule(OWNER, { now: "2026-12-01T00:00:00Z", blocks: [block], holds: [] }).then((v) => {
      finished = true;
      return v;
    });
    await waitForLockWaiters(db, 1);
    expect(finished).toBe(false);
    held.release();
    await held.done;
    expect((await write).blocks).toHaveLength(1);
  });

  it("과목 수정·삭제(F01)는 단독 호출 때도 소유자 잠금을 잡는다", async () => {
    const held = holdLock();
    await held.entered;
    const update = repo.updateCourse(OWNER, course.course_id, { exam_date: "2026-12-02" });
    await waitForLockWaiters(db, 1);
    const del = repo.deleteCourse(OWNER, course.course_id);
    await waitForLockWaiters(db, 2);
    // 잠금을 기다리는 동안에는 아무것도 바뀌지 않음
    expect(await repo.getCourse(OWNER, course.course_id)).toEqual(course);
    held.release();
    await held.done;
    const results = await Promise.allSettled([update, del]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    await expect(repo.getCourse(OWNER, course.course_id)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("과목 삭제와 블록 저장이 동시에 와도 블록이 생긴 과목은 지워지지 않는다 (#80)", async () => {
    // 학습범위만 먼저 저장 (블록 없음 → 지금은 삭제 가능한 상태)
    const { tasks, taskMeta, ...scope } = plan();
    await repo.savePlanAdditions(OWNER, scope);
    const held = holdLock();
    await held.entered;
    const save = repo.savePlanAdditions(OWNER, { tasks, taskMeta });
    await waitForLockWaiters(db, 1);
    const del = repo.deleteCourse(OWNER, course.course_id);
    await waitForLockWaiters(db, 2);
    held.release();
    await held.done;
    const [s, d] = await Promise.allSettled([save, del]);

    // 순서에 기대지 않고 불변식만: 정확히 하나만 성공
    expect([s.status, d.status].sort()).toEqual(["fulfilled", "rejected"]);
    if (s.status === "fulfilled") {
      // 블록 저장이 먼저 → 삭제는 COURSE_HAS_BLOCKS, 과목·블록 그대로
      expect(d.status === "rejected" && d.reason).toBeInstanceOf(CourseNotDeletableError);
      expect((d as PromiseRejectedResult).reason.code).toBe("COURSE_HAS_BLOCKS");
      expect((await repo.loadPlanData(OWNER)).tasks.map((t) => t.task_id)).toEqual(["t1"]);
    } else {
      // 삭제가 먼저 → 블록 저장은 과목 없음으로 거부(validatePlanData), 고아 블록 없음
      expect(s.reason).toBeInstanceOf(PlanValidationError);
      await expect(repo.getCourse(OWNER, course.course_id)).rejects.toBeInstanceOf(NotFoundError);
      expect(await db.task.count()).toBe(0);
    }
  });

  const newSyllabus = () => ({
    kind: "SYLLABUS" as const,
    chapters: [{ chapter_id: "ch2", course_id: course.course_id, name: "Ch.4 리스크 관리" }],
    units: [{ unit_id: "u2", chapter_id: "ch2", name: "VaR", display_order: 1 }],
  });

  it("자료 교체(replaceCourseSource)는 단독 호출 때도 소유자 잠금을 잡는다 (#83)", async () => {
    const held = holdLock();
    await held.entered;
    let finished = false;
    const write = repo.replaceCourseSource(OWNER, course.course_id, newSyllabus()).then((v) => {
      finished = true;
      return v;
    });
    await waitForLockWaiters(db, 1);
    expect(finished).toBe(false);
    expect((await repo.loadPlanData(OWNER)).units).toEqual([]);
    held.release();
    await held.done;
    expect((await write).plan.units.map((u) => u.unit_id)).toEqual(["u2"]);
  });

  it("블록 저장과 자료 교체가 동시에 와도 고아 참조가 없다 (#83)", async () => {
    // 학습범위만 먼저 저장 (블록 없음 → 지금은 교체 가능한 상태)
    const { tasks, taskMeta, ...scope } = plan();
    await repo.savePlanAdditions(OWNER, scope);
    const held = holdLock();
    await held.entered;
    const save = repo.savePlanAdditions(OWNER, { tasks, taskMeta });
    await waitForLockWaiters(db, 1);
    const replace = repo.replaceCourseSource(OWNER, course.course_id, newSyllabus());
    await waitForLockWaiters(db, 2);
    held.release();
    await held.done;
    const [s, r] = await Promise.allSettled([save, replace]);

    // 순서에 기대지 않고 불변식만: 정확히 하나만 성공
    expect([s.status, r.status].sort()).toEqual(["fulfilled", "rejected"]);
    const plan2 = await repo.loadPlanData(OWNER);
    if (s.status === "fulfilled") {
      // 블록 저장이 먼저 → 교체는 COURSE_HAS_BLOCKS, 옛 단원·블록 그대로
      expect(r.status === "rejected" && r.reason).toBeInstanceOf(SourceNotReplaceableError);
      expect((r as PromiseRejectedResult).reason.code).toBe("COURSE_HAS_BLOCKS");
      expect(plan2.units.map((u) => u.unit_id)).toEqual(["u1"]);
      expect(plan2.tasks.map((t) => t.task_id)).toEqual(["t1"]);
    } else {
      // 교체가 먼저 → 블록 저장은 옛 단원 참조로 거부(validatePlanData), 블록 없음
      expect(s.reason).toBeInstanceOf(PlanValidationError);
      expect(plan2.units.map((u) => u.unit_id)).toEqual(["u2"]);
      expect(await db.task.count()).toBe(0);
    }
    // 어느 쪽이든 블록 범위(TaskItem.scope_id, FK 없음)가 모두 존재하는 단원·문항을 가리킴
    const items = await db.taskItem.findMany();
    const unitIds = new Set((await db.studyUnit.findMany()).map((u) => u.unit_id));
    const questionIds = new Set((await db.questionItem.findMany()).map((q) => q.question_id));
    for (const i of items) expect(i.scope_kind === "UNIT" ? unitIds.has(i.scope_id) : questionIds.has(i.scope_id)).toBe(true);
  });

  it("원문 저장의 과목 확인 뒤 과목 삭제가 커밋되면 FK 위반을 500이 아닌 NotFoundError로 알린다 (#80)", async () => {
    // 과목을 지웠지만 아직 커밋하지 않은 트랜잭션: 원문 저장의 findFirst는 과목을 보고, INSERT는 FK 확인에서 행 잠금을 기다림
    const gate = deferred();
    const deleted = deferred();
    const deleting = db.$transaction(async (tx) => {
      await tx.course.delete({ where: { course_id: course.course_id } });
      deleted.resolve();
      await gate.promise;
    });
    await deleted.promise;
    const save = repo.saveExternalSource(OWNER, course.course_id, "SYLLABUS", "Ch.3 파생상품").catch((e: unknown) => e);
    await waitForRowLockWaiter(db);
    gate.resolve();
    await deleting;
    expect(await save).toBeInstanceOf(NotFoundError);
    expect(await db.externalSource.count()).toBe(0);
  });

  it("조회는 잠금을 기다리지 않는다", async () => {
    const held = holdLock();
    await held.entered;
    // 조회가 잠금을 기다린다면 게이트를 풀기 전이라 여기서 멈춤
    await expect(repo.listScheduleBlocks(OWNER)).resolves.toEqual([]);
    await expect(repo.loadPlanData(OWNER)).resolves.toMatchObject({ tasks: [] });
    held.release();
    await held.done;
  });
});

/** 잠금 대기 기본값(5초)보다 충분히 짧은 상한 — 즉시 실패를 확인할 때 사용 */
const DEFAULT_WAIT_BOUND_MS = 2_000;

/** 이 DB에서 행 잠금(advisory가 아닌 Lock 대기)을 기다리는 연결이 생길 때까지 폴링 */
async function waitForRowLockWaiter(db: ReturnType<typeof createTestDb>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [row] = await db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event <> 'advisory'`;
    if ((row?.n ?? 0) > 0) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("행 잠금 대기자가 생기지 않았습니다");
}
