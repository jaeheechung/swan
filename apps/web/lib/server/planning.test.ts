/**
 * 계획·재계획·수행률 서비스 테스트 — 테스트용 DB(TEST_DATABASE_URL), mock 에이전트(검증 래퍼 포함).
 * 명세 §10.2 사례를 이름에 그대로 씁니다. 마이그레이션은 packages/db의 global setup이 적용합니다.
 */
import { createMockAgent, withValidation } from "@swan/agent";
import type { Course } from "@swan/contracts";
import { ConflictError, createPrismaClient, createRepository, NotFoundError, ResumeNoteUpdate } from "@swan/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  buildInitialPlan,
  getOverview,
  getScheduleView,
  getTaskDetail,
  replan,
  submitExternalSource,
  submitProgressAndReplan,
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
