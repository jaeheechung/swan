/**
 * 계획·재계획·수행률 서비스 테스트 — 테스트용 DB(TEST_DATABASE_URL), mock 에이전트(검증 래퍼 포함).
 * 명세 §10.2 사례를 이름에 그대로 씁니다. 마이그레이션은 packages/db의 global setup이 적용합니다.
 */
import { AgentInputError, AgentOutputError, createMockAgent, createRuleBasedAgent, type StudyIntensity, type SwanAgent, withValidation } from "@swan/agent";
import type { Course } from "@swan/contracts";
import {
  ConflictError,
  CourseNotDeletableError,
  createPrismaClient,
  ExamSetLockedError,
  createRepository,
  NotFoundError,
  PlanValidationError,
  type Repository,
  RequestIdReusedError,
  ResumeNoteUpdate,
  SourceNotReplaceableError,
} from "@swan/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  addCourseExam,
  planTargets,
  examAsProblemSet,
  examOptions,
  listCourseExams,
  removeCourseExam,
  splitExamMinutes,
  buildInitialPlan,
  chooseCoreConflictOption,
  CoreConflictStaleError,
  createCourseAndReplan,
  deleteCourse,
  EMPTY_RESULT_KEPT_WARNING,
  getOverview,
  getScheduleView,
  getTaskDetail,
  addManualUnavailableAndReplan,
  deleteManualUnavailableAndReplan,
  loadReplanInput,
  updateManualUnavailableAndReplan,
  NotInConflictError,
  PROBLEM_LIST_REMOVED_WARNING,
  replan,
  RUNNING_SESSION_BUSY_MINUTES,
  STALE_SESSION_MINUTES,
  activeSessionProtection,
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

  it("어제 켜 두고 닫지 않은 타이머(방치)는 직전 학습 이력에 들어가지 않고, 막 켠 타이머는 지금까지 공부한 것으로 본다 (#235)", async () => {
    const task = (await repo.loadPlanData(OWNER)).tasks[0]!;
    await repo.startSession(OWNER, { task_id: task.task_id, at: "2026-12-01T09:00:00Z" });
    // 10시간 뒤: 마지막 이벤트가 180분 넘게 지남 → 이력에 없음
    const past = async (now: string) => ((await loadReplanInput(repo, OWNER, new Date(now))).input.preservedStudyBlocks ?? []).filter((b) => b.end <= now);
    expect(await past("2026-12-01T19:00:00.000Z")).toEqual([]);
    // 60분 뒤: 아직 공부 중 → 09:00~10:00이 이력
    expect(await past("2026-12-01T10:00:00.000Z")).toEqual([expect.objectContaining({ course_id: task.course_id, start: "2026-12-01T09:00:00.000Z", end: "2026-12-01T10:00:00.000Z" })]);
    // 다음 날 돌아와 종료를 눌러도 10시간 공부한 것으로 남지 않음
    const [open] = await repo.listActiveSessions(OWNER);
    expect(open).toBeDefined();
    const sessionId = (await repo.getActiveSession(OWNER, task.task_id))!.session_id;
    await repo.applyTimerEvent(OWNER, sessionId, "END", "2026-12-01T19:00:00Z");
    expect(await past("2026-12-01T19:05:00.000Z")).toEqual([]);
  });

  it("다른 과목에 계획이 있어도, 학습범위가 있고 과업이 없는 과목만 골라 계획을 만든다 — 기존 과업은 그대로 (#214)", async () => {
    const fresh = await repo.createCourse(OWNER, { name: "미적분학2", exam_date: "2026-12-18", priority_level: "NORMAL" });
    await submitExternalSource(repo, agent, OWNER, { course_id: fresh.course_id, kind: "SYLLABUS", text: "1장 ..." });
    const bare = await repo.createCourse(OWNER, { name: "범위 없는 과목", exam_date: "2026-12-18", priority_level: "NORMAL" });
    await repo.createCourse(OWNER, { name: "시험이 지난 과목", exam_date: "2026-11-01", priority_level: "NORMAL" });
    await repo.createCourse(OWNER, { name: "오늘 시험인 과목", exam_date: "2026-12-01", priority_level: "NORMAL" });
    const before = await repo.loadPlanData(OWNER);
    const t = planTargets(before, at("00:00"));
    expect(t.ready.map((c) => c.course_id)).toEqual([fresh.course_id]);
    expect(t.needs_scope.map((c) => c.course_id)).toEqual([bare.course_id]);

    await buildInitialPlan(repo, agent, OWNER, t.ready.map((c) => c.course_id), at("00:00"));
    const after = await repo.loadPlanData(OWNER);
    expect(after.tasks.filter((x) => x.course_id !== fresh.course_id)).toEqual(before.tasks);
    expect(after.tasks.some((x) => x.course_id === fresh.course_id)).toBe(true);
    expect(planTargets(after, at("00:00")).ready).toEqual([]);
  });

  describe("기출 이름 직접 입력 (F03, #228)", () => {
    const ruleAgent = withValidation(createRuleBasedAgent());
    const scoped = async () => {
      const c = await repo.createCourse(OWNER, { name: "인공지능", exam_date: "2026-12-18", priority_level: "NORMAL" });
      await submitExternalSource(repo, agent, OWNER, { course_id: c.course_id, kind: "SYLLABUS", text: "Ch.1 탐색 ..." });
      return c;
    };

    it("기출 이름(90분)만 적으면 과목 전체 중단원에 연결된 문항 조각 2개로 저장되고, 최초 계획에 기출문제풀이 과업 50+40분이 생긴다", async () => {
      const c = await scoped();
      const exam = await addCourseExam(repo, OWNER, c.course_id, { name: " 2025 기말고사 ", minutes: 90 });
      expect(exam).toMatchObject({ course_id: c.course_id, label: "2025 기말고사", estimated_minutes: 90 });
      expect(await listCourseExams(repo, OWNER, c.course_id)).toEqual([exam]);
      const plan = await repo.loadPlanData(OWNER);
      const chapterIds = new Set(plan.chapters.filter((ch) => ch.course_id === c.course_id).map((ch) => ch.chapter_id));
      const unitIds = plan.units.filter((u) => chapterIds.has(u.chapter_id)).map((u) => u.unit_id);
      const qs = plan.questions.filter((q) => q.problem_set_id === exam.problem_set_id);
      expect(qs.map((q) => q.label).sort()).toEqual(["1/2", "2/2"]);
      for (const q of qs) expect([...q.unit_ids].sort()).toEqual([...unitIds].sort());

      await buildInitialPlan(repo, ruleAgent, OWNER, [c.course_id], at("00:00"));
      const after = await repo.loadPlanData(OWNER);
      const meta = new Map((await repo.listTaskMeta(OWNER)).map((m) => [m.task_id, m]));
      const recall = after.tasks.filter((t) => t.course_id === c.course_id && t.activity === "RECALL");
      expect(recall.map((t) => meta.get(t.task_id)!.estimated_minutes)).toEqual([50, 40]);
      // 기출 조각 이름("1/2")에는 "번"을 붙이지 않음 — "2025 기말고사 풀이 1/2: 1/2번"이 아니라 "2025 기말고사 풀이 1/2"
      expect(meta.get(recall[0]!.task_id)!.instruction_text).toBe("2025 기말고사 풀이 1/2");
      const view = await getScheduleView(repo, OWNER, at("00:00"));
      const block = view.blocks.find((b) => b.task_id === recall[0]!.task_id);
      if (block) expect(block.task.scope_labels).toEqual(["2025 기말고사 1/2"]);
      // 기출은 그 과목의 모든 중단원 학습 뒤 (#108)
      for (const t of recall) expect([...t.required_unit_ids].sort()).toEqual([...unitIds].sort());
    });

    it("학습범위가 없으면 409, 계획이 이미 있는 과목이면 409(COURSE_HAS_BLOCKS)이고 아무것도 저장하지 않는다", async () => {
      const empty = await repo.createCourse(OWNER, { name: "확률론", exam_date: "2026-12-18" });
      await expect(addCourseExam(repo, OWNER, empty.course_id, { name: "기출" })).rejects.toBeInstanceOf(ConflictError);
      const err = await addCourseExam(repo, OWNER, course.course_id, { name: "기출" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ExamSetLockedError);
      expect((err as ExamSetLockedError).code).toBe("COURSE_HAS_BLOCKS");
      expect(await repo.listExamSets(OWNER)).toEqual([]);
    });

    it("기출을 지우면 문항도 사라지고, 문제 목록(외부 AI)을 다시 내도 직접 넣은 기출은 남는다. 실라버스를 다시 내면 함께 지워진다", async () => {
      const c = await scoped();
      const keep = await addCourseExam(repo, OWNER, c.course_id, { name: "2024 기말" });
      const gone = await addCourseExam(repo, OWNER, c.course_id, { name: "2023 기말", minutes: 30 });
      await removeCourseExam(repo, OWNER, c.course_id, gone.problem_set_id);
      await expect(removeCourseExam(repo, OWNER, c.course_id, gone.problem_set_id)).rejects.toBeInstanceOf(NotFoundError);
      await submitExternalSource(repo, agent, OWNER, { course_id: c.course_id, kind: "RECALL_PROBLEM_LIST", text: "연습문제 1-2번" });
      await submitExternalSource(repo, agent, OWNER, { course_id: c.course_id, kind: "RECALL_PROBLEM_LIST", text: "연습문제 3-4번" });
      expect((await listCourseExams(repo, OWNER, c.course_id)).map((e) => e.label)).toEqual([keep.label]);
      const plan = await repo.loadPlanData(OWNER);
      expect(plan.problemSets.filter((p) => p.course_id === c.course_id).length).toBeGreaterThan(1);
      const again = await submitExternalSource(repo, agent, OWNER, { course_id: c.course_id, kind: "SYLLABUS", text: "Ch.2 다시 ..." });
      expect(await listCourseExams(repo, OWNER, c.course_id)).toEqual([]);
      // 기출 탭에서 다시 넣으라고 따로 알림
      expect(again.warnings).toContainEqual(expect.stringContaining("직접 넣은 기출(2024 기말)도 옛 단원에 연결돼 있어 함께 지웠습니다"));
    });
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

  it("예정 배정을 일찍 시작해 부분 수행을 기록하면 배정이 실행 구간으로 남고, 같은 배정으로 다시 시작할 수 있다 (#69)", async () => {
    const first = initial.blocks[0]!;
    expect(first.start).toBe("2026-12-01T09:00:00.000Z");
    const s = await repo.startSession(OWNER, { task_id: first.task_id, block_id: first.block_id, at: at("08:10").toISOString() });
    await repo.applyTimerEvent(OWNER, s.session_id, "END", at("08:40").toISOString());
    const r = await submitProgressAndReplan(
      repo,
      OWNER,
      { request_id: "req-early-50", task_id: first.task_id, session_id: s.session_id, progress_percent: 50 },
      at("08:41"),
    );

    const kept = r.schedule.blocks.find((b) => b.block_id === first.block_id)!;
    expect(kept).toMatchObject({ start: at("08:10").toISOString(), end: at("08:40").toISOString(), is_past: true });
    expect((await repo.getSession(OWNER, s.session_id)).block_id).toBe(first.block_id);
    // 남은 분량은 앞으로의 시간에 다시 배치되고, 실행 구간과 겹치지 않음
    const future = blocksOf(r.schedule, first.task_id).filter((b) => !b.is_past);
    expect(future.length).toBeGreaterThan(0);
    for (const b of future) expect(Date.parse(b.start)).toBeGreaterThanOrEqual(at("08:41").getTime());

    // 같은 화면(같은 배정 ID)에서 다시 시작 — 404가 아님
    const again = await repo.startSession(OWNER, { task_id: first.task_id, block_id: first.block_id, at: at("08:45").toISOString() });
    expect(again.status).toBe("RUNNING");
  });

  it("실행 중 과업 보호 — 진행 중 세션의 배정은 재계획에서 남고, 그 구간에 다른 배정이 겹치지 않음", async () => {
    const target = initial.blocks.find((b) => b.start === "2026-12-01T10:00:00.000Z") ?? initial.blocks[1]!;
    await repo.startSession(OWNER, { task_id: target.task_id, block_id: target.block_id, at: target.start });
    const v = await replan(repo, OWNER, "MANUAL", new Date(new Date(target.start).getTime() + 5 * 60000));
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

  it("배정 시간을 넘겨 진행 중인 세션의 Task도 재계획에서 다시 배치되지 않는다 (#70)", async () => {
    const first = initial.blocks[0]!;
    await repo.startSession(OWNER, { task_id: first.task_id, block_id: first.block_id, at: first.start });
    // 배정 종료(10:00)를 넘긴 10:10에 재계획 — 세션은 계속 RUNNING
    const v = await replan(repo, OWNER, "MANUAL", at("10:10"));
    expect(blocksOf(v, first.task_id).filter((b) => !b.is_past)).toEqual([]);
    expect(v.holds.some((h) => h.task_id === first.task_id)).toBe(false);
    const { input } = await loadReplanInput(repo, OWNER, at("10:10"));
    expect(input.tasks.some((t) => t.task_id === first.task_id)).toBe(false);
    expect(input.inProgressTasks?.map((t) => t.task_id)).toContain(first.task_id);
    // 계속 공부 중인 지금부터 30분에는 다른 과업을 배치하지 않음 (§11 "실행 중 과업 보호")
    const studyingEnd = at("10:40").getTime();
    for (const b of v.blocks.filter((x) => !x.is_past)) {
      expect(Date.parse(b.start) >= studyingEnd || Date.parse(b.end) <= at("10:10").getTime()).toBe(true);
    }
  });

  it("PAUSED 세션의 Task도 보호된다 — 지금 공부 중은 아니므로 지금 시간에는 다른 과업이 배치될 수 있음 (#70)", async () => {
    const first = initial.blocks[0]!;
    const s = await repo.startSession(OWNER, { task_id: first.task_id, block_id: first.block_id, at: first.start });
    await repo.applyTimerEvent(OWNER, s.session_id, "PAUSE", at("09:50").toISOString());
    const v = await replan(repo, OWNER, "MANUAL", at("10:10"));
    expect(blocksOf(v, first.task_id).filter((b) => !b.is_past)).toEqual([]);
    expect(v.holds.some((h) => h.task_id === first.task_id)).toBe(false);
    const { input } = await loadReplanInput(repo, OWNER, at("10:10"));
    expect(input.inProgressTasks?.map((t) => t.task_id)).toContain(first.task_id);
    expect(input.busy?.some((b) => Date.parse(b.start) === at("10:10").getTime())).toBe(false);
  });

  it("세션을 끝내면 보호가 풀려 그 Task가 다시 배치된다 (#70)", async () => {
    const first = initial.blocks[0]!;
    const s = await repo.startSession(OWNER, { task_id: first.task_id, block_id: first.block_id, at: first.start });
    expect(blocksOf(await replan(repo, OWNER, "MANUAL", at("10:10")), first.task_id).filter((b) => !b.is_past)).toEqual([]);
    await repo.applyTimerEvent(OWNER, s.session_id, "END", at("10:20").toISOString());
    const v = await replan(repo, OWNER, "MANUAL", at("10:21"));
    const future = blocksOf(v, first.task_id).filter((b) => !b.is_past);
    expect(future.length).toBeGreaterThan(0);
    for (const b of future) expect(Date.parse(b.start)).toBeGreaterThanOrEqual(at("10:21").getTime());
  });

  it("마지막 타이머 조작이 3시간보다 오래된 세션은 방치로 보고 보호하지 않는다 — 그 Task는 다시 배치됨 (#70)", async () => {
    const first = initial.blocks[0]!;
    const s = await repo.startSession(OWNER, { task_id: first.task_id, block_id: first.block_id, at: first.start });
    await repo.applyTimerEvent(OWNER, s.session_id, "PAUSE", at("09:30").toISOString());
    // PAUSE(09:30)로부터 3시간이 되기 직전에는 보호, 지나면 다음 날 배치로 돌아옴
    expect(blocksOf(await replan(repo, OWNER, "MANUAL", at("12:29")), first.task_id).filter((b) => !b.is_past)).toEqual([]);
    const v = await replan(repo, OWNER, "MANUAL", at("12:31"));
    const placed = blocksOf(v, first.task_id).filter((b) => !b.is_past).length > 0;
    expect(placed).toBe(true);
    // 세션은 끝내지 않음 — 실제 학습시간을 추측해 기록하지 않음
    expect((await repo.getSession(OWNER, s.session_id)).status).toBe("PAUSED");
  });

  it("일찍 실행해 옮긴(지난) 배정으로 다시 시작한 뒤 재계획해도 그 Task를 다시 배치하지 않는다 (#69·#70)", async () => {
    const first = initial.blocks[0]!;
    const s = await repo.startSession(OWNER, { task_id: first.task_id, block_id: first.block_id, at: at("08:10").toISOString() });
    await repo.applyTimerEvent(OWNER, s.session_id, "END", at("08:40").toISOString());
    await submitProgressAndReplan(
      repo,
      OWNER,
      { request_id: "req-early-70", task_id: first.task_id, session_id: s.session_id, progress_percent: 50 },
      at("08:41"),
    );
    // 08:10~08:40으로 옮겨진(이미 지난) 배정으로 다시 시작
    await repo.startSession(OWNER, { task_id: first.task_id, block_id: first.block_id, at: at("08:45").toISOString() });
    const v = await replan(repo, OWNER, "MANUAL", at("08:50"));
    expect(blocksOf(v, first.task_id).filter((b) => !b.is_past)).toEqual([]);
    expect(v.holds.some((h) => h.task_id === first.task_id)).toBe(false);
    expect(v.blocks.find((b) => b.block_id === first.block_id)).toMatchObject({ start: at("08:10").toISOString(), end: at("08:40").toISOString() });
    // 공부 중인 08:50~09:20에는 다른 과업이 없음
    for (const b of v.blocks.filter((x) => !x.is_past)) expect(Date.parse(b.start)).toBeGreaterThanOrEqual(at("09:20").getTime());
  });

  it("지난 배정·배정 없이 시작한 세션의 Task도 실행 중이면 보호된다 (#70)", async () => {
    const [a, b] = [...new Set(initial.blocks.map((x) => x.task_id))];
    const pastBlock = initial.blocks.find((x) => x.task_id === a)!;
    // 지난 배정에서 타이머 시작 (13:00, 배정은 이미 끝남)
    await repo.startSession(OWNER, { task_id: a!, block_id: pastBlock.block_id, at: at("13:00").toISOString() });
    // 배정 없이 시작
    await repo.startSession(OWNER, { task_id: b!, at: at("13:00").toISOString() });
    const v = await replan(repo, OWNER, "MANUAL", at("13:05"));
    for (const id of [a!, b!]) expect(blocksOf(v, id).filter((x) => !x.is_past)).toEqual([]);
  });

  it("실행 중인 첫 학습이 재배정 목록에서 빠져도 기출의 선행조건으로 남는다", async () => {
    const learning = initial.blocks.find(b => b.task.activity === "LEARN")!;
    await repo.startSession(OWNER, { task_id: learning.task_id, block_id: learning.block_id, at: learning.start });
    const view = await replan(repo, OWNER, "MANUAL", new Date(Date.parse(learning.start) + 60_000));
    expect(view.blocks.some(b => b.task.activity === "RECALL" && !b.is_past)).toBe(false);
    expect(view.holds.some(h => h.reason === "PREREQUISITE")).toBe(true);
  });

  it("가용시간이 줄면 남은 과업을 다시 계산하고 용량 부족은 보류 후보로 — 보류 ≠ 삭제, 부분 수행과 동시 표시", async () => {
    const taskId = initial.blocks[0]!.task_id;
    await submitProgressAndReplan(repo, OWNER, { request_id: "req-cap-0001", task_id: taskId, progress_percent: 70, note: "메모" }, at("08:00"));
    await repo.replaceAvailability(OWNER, [{ start: "2026-12-01T09:00:00Z", end: "2026-12-01T09:30:00Z" }]);
    const v = await replan(repo, OWNER, "MANUAL", at("08:00"));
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
        replan(repo, OWNER, "MANUAL", at("00:00")),
      ]);
      expect(u.replanned).toBe(true);
      const blocks = await repo.listScheduleBlocks(OWNER);
      for (const b of blocks) expect(new Date(b.end).getTime()).toBeLessThanOrEqual(new Date("2026-12-02T00:00:00Z").getTime());
      const sequential = await replan(repo, OWNER, "MANUAL", at("00:00"));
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

    it("같은 내용(파일·텍스트·시험범위)을 다시 올리면 지금 저장된 대단원 묶음을 previous로 넘기고, 내용이 다르면 넘기지 않는다 (#187 결정성)", async () => {
      const c = await newCourse();
      const mock = createMockAgent();
      const calls: Parameters<SwanAgent["readSyllabus"]>[] = [];
      const a = withValidation({ ...mock, readSyllabus: (...args) => (calls.push(args), mock.readSyllabus(...args)) });

      const first = await submitSyllabusUpload(repo, a, OWNER, { course_id: c.course_id, files: [pdf], exam_scope: "기말고사" });
      expect(calls[0]![1].previous).toBeUndefined();
      await submitSyllabusUpload(repo, a, OWNER, { course_id: c.course_id, files: [pdf], exam_scope: " 기말고사 " });
      const units = [...first.units!].sort((x, y) => x.display_order - y.display_order);
      expect(calls[1]![1].previous?.chapters.flatMap((ch) => ch.units)).toEqual(units.map((u) => u.name));
      expect(calls[1]![1].previous?.chapters.map((ch) => ch.name)).toEqual(first.chapters!.map((ch) => ch.name));
      // 시험범위나 파일이 바뀌면 다시 해석
      await submitSyllabusUpload(repo, a, OWNER, { course_id: c.course_id, files: [pdf], exam_scope: "중간고사" });
      expect(calls[2]![1].previous).toBeUndefined();
      const other = { ...pdf, data: new TextEncoder().encode("%PDF-1.7 다른 파일") };
      await submitSyllabusUpload(repo, a, OWNER, { course_id: c.course_id, files: [other], exam_scope: "중간고사" });
      expect(calls[3]![1].previous).toBeUndefined();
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

  describe("실라버스 단원별 주 수 → 최초 계획 예상시간 (F02→F04, #191)", () => {
    const pdf = { name: "강의계획서.pdf", mime_type: "application/pdf" as const, data: new TextEncoder().encode("%PDF-1.7 ...") };
    const newCourse = () => repo.createCourse(OWNER, { name: "인공지능", exam_date: "2026-12-18", priority_level: "NORMAL" });
    /** readSyllabus가 단원마다 주어진 주 수(null이면 빼기)를 workloads로 돌려주는 에이전트 */
    const withWeeks = (weeks: (number | null)[]) => {
      const mock = createMockAgent();
      const rule = createRuleBasedAgent();
      const seen: unknown[] = [];
      const a = withValidation({
        ...mock,
        async readSyllabus(course, input, ctx) {
          const out = await mock.readSyllabus(course, input, ctx);
          const workloads = out.units.flatMap((u, i) => (weeks[i] == null ? [] : [{ unit_id: u.unit_id, weeks: weeks[i]! }]));
          return { ...out, ...(workloads.length ? { workloads } : {}) };
        },
        async buildInitialTasks(ctx, options) {
          seen.push(options?.unit_workloads);
          return rule.buildInitialTasks(ctx, options);
        },
      });
      return { agent: a, seen };
    };
    const byUnit = <T extends { unit_id: string }>(xs: T[]) => [...xs].sort((x, y) => (x.unit_id < y.unit_id ? -1 : 1));
    /** 그 과목 단원별 학습(LEARN) 예상시간 합 (단원 표시 순서) */
    const learnMinutesByUnit = async (courseId: string) => {
      const [plan, meta] = await Promise.all([repo.loadPlanData(OWNER), repo.listTaskMeta(OWNER)]);
      const chapterIds = new Set(plan.chapters.filter((ch) => ch.course_id === courseId).map((ch) => ch.chapter_id));
      const units = plan.units.filter((u) => chapterIds.has(u.chapter_id)).sort((x, y) => x.display_order - y.display_order);
      const minutesOf = new Map(meta.map((m) => [m.task_id, m.estimated_minutes]));
      return units.map((u) =>
        plan.tasks
          .filter((t) => t.activity === "LEARN" && t.round_no === 1 && t.required_unit_ids.length === 0 && t.items.some((i) => i.scope_ref.id === u.unit_id))
          .reduce((sum, t) => sum + minutesOf.get(t.task_id)!, 0),
      );
    };

    it("주 수가 적힌 실라버스를 올리고 최초 계획을 만들면 단원마다 주 수 비율에 맞는 학습 시간이 나온다 (중요도 보통 = 기준 40분, #227 · 평균 2주에서 3주 단원은 60분)", async () => {
      const c = await newCourse();
      const { agent: a, seen } = withWeeks([3, 1, 2]);
      const r = await submitSyllabusUpload(repo, a, OWNER, { course_id: c.course_id, files: [pdf] });
      expect(r.units).toHaveLength(3);
      const ids = r.units!.map((u) => u.unit_id) as [string, string, string];
      expect(byUnit(await repo.listUnitWorkloads(OWNER))).toEqual(
        byUnit([{ unit_id: ids[0], weeks: 3 }, { unit_id: ids[1], weeks: 1 }, { unit_id: ids[2], weeks: 2 }]),
      );

      await buildInitialPlan(repo, a, OWNER, [c.course_id], at("00:00"));
      expect(seen).toHaveLength(1);
      expect(seen[0]).toHaveLength(3);
      expect(await learnMinutesByUnit(c.course_id)).toEqual([60, 20, 40]);
    });

    it("주 수가 없는 실라버스·짭라버스 텍스트는 지금과 같이 넘기지 않고, 일부 단원만 있으면 그 단원만 넘긴다", async () => {
      const c = await newCourse();
      const none = withWeeks([]);
      await submitSyllabusUpload(repo, none.agent, OWNER, { course_id: c.course_id, files: [pdf] });
      expect(await repo.listUnitWorkloads(OWNER)).toEqual([]);
      await buildInitialPlan(repo, none.agent, OWNER, [c.course_id], at("00:00"));
      expect(none.seen).toEqual([undefined]);
      expect(await learnMinutesByUnit(c.course_id)).toEqual([40, 40, 40]);

      const c2 = await repo.createCourse(OWNER, { name: "확률론", exam_date: "2026-12-18" });
      const part = withWeeks([2, null, 2]);
      const up = await submitSyllabusUpload(repo, part.agent, OWNER, { course_id: c2.course_id, files: [pdf] });
      await buildInitialPlan(repo, part.agent, OWNER, [c2.course_id], at("00:00"));
      // 다른 과목(c)의 값은 섞이지 않고 이 과목의 주 수가 있는 단원만
      expect(part.seen).toHaveLength(1);
      expect(byUnit(part.seen[0] as { unit_id: string }[])).toEqual(
        byUnit([{ unit_id: up.units![0]!.unit_id, weeks: 2 }, { unit_id: up.units![2]!.unit_id, weeks: 2 }]),
      );
    });

    it("학습범위를 다시 제출하면 옛 단원의 값이 남지 않는다 (짭라버스 텍스트 재제출·주 수가 바뀐 파일 재제출)", async () => {
      const c = await newCourse();
      await submitSyllabusUpload(repo, withWeeks([3, 1, 2]).agent, OWNER, { course_id: c.course_id, files: [pdf] });
      await submitExternalSource(repo, agent, OWNER, { course_id: c.course_id, kind: "PSEUDO_SYLLABUS", text: "가상 계획서" });
      expect(await repo.listUnitWorkloads(OWNER)).toEqual([]);

      await submitSyllabusUpload(repo, withWeeks([1, 1, 1]).agent, OWNER, { course_id: c.course_id, files: [pdf] });
      const again = await submitSyllabusUpload(repo, withWeeks([4]).agent, OWNER, { course_id: c.course_id, files: [pdf] });
      expect(await repo.listUnitWorkloads(OWNER)).toEqual([{ unit_id: again.units![0]!.unit_id, weeks: 4 }]);
    });

    it("이번 결과에 없는 단원을 가리키는 주 수는 422(PLAN_VALIDATION)이고 아무것도 저장하지 않는다", async () => {
      const c = await newCourse();
      const mock = createMockAgent();
      const raw: SwanAgent = {
        ...mock,
        async readSyllabus(course, input, ctx) {
          return { ...(await mock.readSyllabus(course, input, ctx)), workloads: [{ unit_id: "unit_missing", weeks: 2 }] };
        },
      };
      // 검증 래퍼도 막지만, 저장소가 마지막으로 다시 확인하는지 보려고 래퍼 없이 부름
      const err = await submitSyllabusUpload(repo, raw, OWNER, { course_id: c.course_id, files: [pdf] }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PlanValidationError);
      expect((await repo.loadPlanData(OWNER)).chapters.some((ch) => ch.course_id === c.course_id)).toBe(false);
      expect(await repo.listUnitWorkloads(OWNER)).toEqual([]);
    });
  });

  describe("실제 공부 시간으로 예상시간 보정 (F08, #185)", () => {
    /** 첫 학습을 타이머로 공부(분)한 뒤 수행률 응답 */
    const studyFirstLearn = async (activeMinutes: number, percent: number, requestId: string) => {
      const first = initial.blocks.find((b) => b.task.activity === "LEARN")!;
      const s = await repo.startSession(OWNER, { task_id: first.task_id, block_id: first.block_id, at: at("09:00").toISOString() });
      await repo.applyTimerEvent(OWNER, s.session_id, "END", new Date(at("09:00").getTime() + activeMinutes * 60_000).toISOString());
      await repo.submitProgress(OWNER, { request_id: requestId, task_id: first.task_id, session_id: s.session_id, progress_percent: percent });
      return first.task_id;
    };
    /** 재계획 입력에서 그 과목의 남은 학습(LEARN) 과업 예상시간 */
    const learnEstimates = async (exclude: string) => {
      const { input } = await loadReplanInput(repo, OWNER, at("10:00"));
      return input.tasks.filter((t) => t.activity === "LEARN" && t.task_id !== exclude).map((t) => input.estimatedMinutes[t.task_id]);
    };

    it("기록이 없으면 지금과 같은 결과 — 처음 예상시간 × 잔여율", async () => {
      const { input, meta } = await loadReplanInput(repo, OWNER, at("10:00"));
      for (const t of input.tasks) {
        const m = meta.find((x) => x.task_id === t.task_id)!;
        expect(input.estimatedMinutes[t.task_id]).toBe(m.estimated_minutes);
      }
    });

    it("60분 학습을 43분에 100% 끝내면 같은 과목의 남은 학습 예상시간이 약 0.72배, 복습·기출과 처음 예상시간은 그대로", async () => {
      const before = await loadReplanInput(repo, OWNER, at("10:00"));
      const done = await studyFirstLearn(43, 100, "req-speed-43");
      const learnMeta = before.meta.find((m) => m.task_id === done)!;
      expect(learnMeta.estimated_minutes).toBe(60);

      const { input, meta } = await loadReplanInput(repo, OWNER, at("10:00"));
      const others = input.tasks.filter((t) => t.task_id !== done);
      expect(others.some((t) => t.activity === "LEARN")).toBe(true);
      for (const t of others) {
        const m = meta.find((x) => x.task_id === t.task_id)!;
        const expected = t.activity === "LEARN" ? Math.ceil((m.estimated_minutes * 43) / 60) : m.estimated_minutes;
        expect(input.estimatedMinutes[t.task_id]).toBe(expected);
      }
      // 처음 예상시간(task_plan_meta)은 바뀌지 않음
      expect(meta).toEqual(before.meta);
    });

    it("타이머만 켜 두고 0% 응답하거나, 오래 켜 두고 조금만 응답한 이상값은 표본이 아니다", async () => {
      const zero = await studyFirstLearn(180, 0, "req-speed-zero");
      expect(await learnEstimates(zero)).toEqual((await learnEstimates(zero)).map(() => 60));

      // 같은 과업을 다시 300분 켜 두고 10% 응답 → 속도 300 / (60 × 10%) = 50배 → 이상값이라 빼고 그대로 60분
      const s = await repo.startSession(OWNER, { task_id: zero, at: at("12:00").toISOString() });
      await repo.applyTimerEvent(OWNER, s.session_id, "END", at("17:00").toISOString());
      await repo.submitProgress(OWNER, { request_id: "req-speed-long", task_id: zero, session_id: s.session_id, progress_percent: 10 });
      expect(await learnEstimates(zero)).toEqual((await learnEstimates(zero)).map(() => 60));
    });

    it("하루 정리로 낸 응답은 배정의 세션이 붙어도 표본이 아니다 (리뷰 #195)", async () => {
      const first = initial.blocks.find((b) => b.task.activity === "LEARN")!;
      const s = await repo.startSession(OWNER, { task_id: first.task_id, block_id: first.block_id, at: at("09:00").toISOString() });
      await repo.applyTimerEvent(OWNER, s.session_id, "END", at("09:20").toISOString());
      await submitDailyReview(repo, OWNER, { request_id: "review-speed-01", items: [{ block_id: first.block_id, progress_percent: 100 }] }, at("11:30"));
      expect(await repo.listStudySpeedSamples(OWNER)).toEqual([]);
      expect(await learnEstimates(first.task_id)).toEqual((await learnEstimates(first.task_id)).map(() => 60));
    });

    it("한 블록을 세션 여러 개로 공부하고 마지막 세션으로 응답하면 세션 시간을 모두 합친다 (20분 + 23분 = 43분, 리뷰 #195)", async () => {
      const first = initial.blocks.find((b) => b.task.activity === "LEARN")!;
      const a = await repo.startSession(OWNER, { task_id: first.task_id, block_id: first.block_id, at: at("09:00").toISOString() });
      await repo.applyTimerEvent(OWNER, a.session_id, "END", at("09:20").toISOString());
      const b = await repo.startSession(OWNER, { task_id: first.task_id, block_id: first.block_id, at: at("09:25").toISOString() });
      await repo.applyTimerEvent(OWNER, b.session_id, "END", at("09:48").toISOString());
      await repo.submitProgress(OWNER, { request_id: "req-speed-multi", task_id: first.task_id, session_id: b.session_id, progress_percent: 100 });
      expect(await repo.listStudySpeedSamples(OWNER)).toEqual([expect.objectContaining({ task_id: first.task_id, active_seconds: 43 * 60, done_percent: 100 })]);
      expect(await learnEstimates(first.task_id)).toEqual((await learnEstimates(first.task_id)).map(() => 43));
    });

    it("앞 응답에 쓴 세션은 다음 응답 시간에 다시 세지 않는다 — 70%에 42분, 이어서 30%에 18분", async () => {
      const first = initial.blocks.find((b) => b.task.activity === "LEARN")!;
      const a = await repo.startSession(OWNER, { task_id: first.task_id, at: at("09:00").toISOString() });
      await repo.applyTimerEvent(OWNER, a.session_id, "END", at("09:42").toISOString());
      await repo.submitProgress(OWNER, { request_id: "req-speed-70", task_id: first.task_id, session_id: a.session_id, progress_percent: 70 });
      const b = await repo.startSession(OWNER, { task_id: first.task_id, at: at("10:00").toISOString() });
      await repo.applyTimerEvent(OWNER, b.session_id, "END", at("10:18").toISOString());
      await repo.submitProgress(OWNER, { request_id: "req-speed-30", task_id: first.task_id, session_id: b.session_id, progress_percent: 100 });
      expect((await repo.listStudySpeedSamples(OWNER)).map((x) => [x.active_seconds / 60, x.done_percent])).toEqual([[42, 70], [18, 30]]);
    });

    it("수행 화면의 남은 예상 시간은 재계획 입력과 같다 — 60분 학습을 30분에 100% 끝내면 다른 학습 과업 상세도 30분 (#279)", async () => {
      const { input: before } = await loadReplanInput(repo, OWNER, at("10:00"));
      const other = before.tasks.find((t) => t.activity === "LEARN" && t.task_id !== initial.blocks.find((b) => b.task.activity === "LEARN")!.task_id)!;
      // 기록 전에는 둘 다 처음 예상시간 그대로
      expect((await getTaskDetail(repo, OWNER, other.task_id, at("10:00"))).remaining_estimate_minutes).toBe(before.estimatedMinutes[other.task_id]);
      expect(before.estimatedMinutes[other.task_id]).toBe(60);

      const done = await studyFirstLearn(30, 100, "req-speed-279");
      const { input } = await loadReplanInput(repo, OWNER, at("10:00"));
      expect(input.estimatedMinutes[other.task_id]).toBe(30); // 실측 속도 0.5배
      // 수행률 기록 직후 다시 불러온 과업 상세(화면이 load()로 다시 읽는 값)가 스케줄러 입력과 같음
      for (const t of input.tasks) {
        expect((await getTaskDetail(repo, OWNER, t.task_id, at("10:00"))).remaining_estimate_minutes).toBe(input.estimatedMinutes[t.task_id]);
      }
      // 끝낸 과업은 0분
      expect((await getTaskDetail(repo, OWNER, done, at("10:00"))).remaining_estimate_minutes).toBe(0);
    });

    it("복습 속도는 복습에만 쓴다 — 복습을 예상의 절반에 끝내면 다른 복습만 0.5배, 학습은 그대로", async () => {
      const { input: before, meta } = await loadReplanInput(repo, OWNER, at("10:00"));
      const reviews = before.tasks.filter((t) => t.activity === "REVIEW");
      expect(reviews.length).toBeGreaterThan(1);
      const target = reviews[0]!;
      const est = meta.find((m) => m.task_id === target.task_id)!.estimated_minutes;
      const s = await repo.startSession(OWNER, { task_id: target.task_id, at: at("09:00").toISOString() });
      await repo.applyTimerEvent(OWNER, s.session_id, "END", new Date(at("09:00").getTime() + (est / 2) * 60_000).toISOString());
      await repo.submitProgress(OWNER, { request_id: "req-speed-review", task_id: target.task_id, session_id: s.session_id, progress_percent: 100 });

      const { input } = await loadReplanInput(repo, OWNER, at("10:00"));
      for (const t of input.tasks.filter((x) => x.task_id !== target.task_id)) {
        const m = meta.find((x) => x.task_id === t.task_id)!.estimated_minutes;
        expect(input.estimatedMinutes[t.task_id]).toBe(t.activity === "REVIEW" ? Math.ceil(m * 0.5) : m);
      }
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
      const v = await replan(repo, OWNER, "MANUAL", at("08:00", "02"));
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

    /** 12-02 10:00 기준 지난 배정 중 둘로 나뉜 블록의 두 배정(시간 순)과 다른 과업의 지난 배정 하나 */
    const splitPast = (NOW: Date) => {
      const past = initial.blocks.filter((b) => new Date(b.end).getTime() <= NOW.getTime());
      const split = past
        .filter((b) => past.filter((x) => x.task_id === b.task_id).length >= 2)
        .sort((a, b) => a.start.localeCompare(b.start) || a.split_index - b.split_index);
      const first = split[0]!;
      const second = split.find((x) => x.task_id === first.task_id && x.block_id !== first.block_id)!;
      const other = past.find((x) => x.task_id !== first.task_id)!;
      expect(first && second && other).toBeTruthy();
      return { first, second, other };
    };

    it("나뉜 두 배정을 모두 100%로 답하면 거부되고 어느 배정인지 알려 준다 — 앞 배정만 100%면 함께 답한 과업과 저장되고, 뒤 배정은 정리 대상에서 빠진다 (#273)", async () => {
      // 픽스처: 12-01 12:30~13:00·12-02 09:00~09:30은 둘로 나뉜 인출 블록 (12-02 10:00 기준 모두 지난 배정)
      const NOW = at("10:00", "02");
      const { first, second, other } = splitPast(NOW);

      // 두 배정 모두 100% (+ 다른 과업): 수행률 규칙대로 뒤 배정은 잔여 0이라 거부, 한 트랜잭션이라 아무것도 저장되지 않음
      const both = submitDailyReview(
        repo,
        OWNER,
        {
          request_id: "review-split-both",
          items: [
            { block_id: second.block_id, progress_percent: 100 },
            { block_id: first.block_id, progress_percent: 100 },
            { block_id: other.block_id, progress_percent: 50 },
          ],
        },
        NOW,
      );
      await expect(both).rejects.toMatchObject({ code: "TASK_COMPLETED", blockId: second.block_id });
      expect(await repo.listProgressRecords(OWNER)).toHaveLength(0);

      // 화면이 허용하는 답(앞 배정만 100%, 뒤 배정은 답하지 않음)은 함께 답한 과업과 저장됨
      const res = await submitDailyReview(
        repo,
        OWNER,
        {
          request_id: "review-split-once",
          items: [
            { block_id: first.block_id, progress_percent: 100 },
            { block_id: other.block_id, progress_percent: 50 },
          ],
        },
        NOW,
      );
      expect(await remainingOf(first.task_id)).toBe(0);
      expect(res.schedule.blocks.find((b) => b.block_id === other.block_id)?.review_status).toBe("RECORDED");
      // 뒤 배정은 기록 없이(UNRECORDED, 자동 0% 없음) 남지만 과업 잔여가 0이라 하루 정리 대상(UNRECORDED && 잔여 > 0)이 아님
      expect(res.schedule.blocks.find((b) => b.block_id === second.block_id)).toMatchObject({ review_status: "UNRECORDED", task: { remaining_percent: 0 } });
      expect(await repo.listProgressRecords(OWNER, first.task_id)).toHaveLength(1);
    });

    it("나뉜 두 배정을 앞 50%·뒤 100%로 답하면 시간 순으로 적용돼 저장된다 (#273)", async () => {
      const { first, second } = splitPast(at("10:00", "02"));
      const res = await submitDailyReview(
        repo,
        OWNER,
        {
          request_id: "review-split-half",
          items: [
            { block_id: second.block_id, progress_percent: 100 },
            { block_id: first.block_id, progress_percent: 50 },
          ],
        },
        at("10:00", "02"),
      );
      expect(res.items.find((i) => i.block_id === first.block_id)?.record).toMatchObject({ remaining_before: 100, remaining_after: 50 });
      expect(res.items.find((i) => i.block_id === second.block_id)?.record).toMatchObject({ remaining_before: 50, remaining_after: 0 });
      expect(await remainingOf(first.task_id)).toBe(0);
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
      await replan(repo, OWNER, "MANUAL", later);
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
      await replan(repo, OWNER, "MANUAL", later);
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
      const now = new Date(Date.parse(running.start) + 5 * 60_000).toISOString();
      expect(input.preservedStudyBlocks).toEqual([
        { course_id: running.task.course_id, start: running.start, end: now },
        { course_id: running.task.course_id, start: now, end: running.end },
      ]);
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

  describe("날짜별 수동 불가 구간 (F01·F09, #145)", () => {
    const NOW = new Date("2026-12-07T00:00:00.000Z"); // KST 12-07(월) 09:00
    const OTHER = "owner-web-other";
    const WED_19_22 = [{ weekday: "WED" as const, start: "19:00", end: "22:00" }];
    const kst = (date: string, hhmm: string) => new Date(`2026-12-${date}T${hhmm}:00+09:00`).toISOString();
    /** 그날(KST) 첫 미래 배정의 시작 */
    const firstStartOn = (v: ScheduleView, date: string) =>
      v.blocks.filter((b) => !b.is_past && b.start >= kst(date, "00:00") && b.start < kst(date, "23:59")).map((b) => b.start).sort()[0];
    const thisWed = { start: kst("09", "19:00"), end: kst("09", "20:00") };

    beforeEach(async () => {
      await saveWeeklyAvailabilityAndReplan(repo, OWNER, WED_19_22, NOW);
    });

    it("매주 수 19~22시 학생이 이번 수요일만 19~20시 불가 입력 → 다시 열어도 남고, 그 주는 20시·다음 주는 19시부터 배정", async () => {
      const r = await addManualUnavailableAndReplan(repo, OWNER, thisWed, NOW);
      expect(r.unavailable).toMatchObject({ start: thisWed.start, end: thisWed.end });
      expect(await repo.listManualUnavailable(OWNER)).toEqual([r.unavailable]);
      expect(firstStartOn(r.schedule, "09")).toBe(kst("09", "20:00"));
      expect(firstStartOn(r.schedule, "16")).toBe(kst("16", "19:00"));
      const { input } = await loadReplanInput(repo, OWNER, NOW);
      expect(input.manualUnavailable).toEqual([r.unavailable]);
      // 주간 기본 시간은 그대로
      expect(await repo.listWeeklyAvailability(OWNER)).toEqual([{ weekday: 3, start_minute: 19 * 60, end_minute: 22 * 60 }]);
    });

    it("예외를 수정·삭제해도 다른 날짜의 예외와 주간 기본 시간은 유지되고, 다른 학생에게는 영향이 없다", async () => {
      await repo.ensureUser(OTHER, "다른 학생");
      const a = (await addManualUnavailableAndReplan(repo, OWNER, thisWed, NOW)).unavailable;
      const b = (await addManualUnavailableAndReplan(repo, OWNER, { start: kst("16", "21:00"), end: kst("16", "22:00") }, NOW)).unavailable;
      const others = (await addManualUnavailableAndReplan(repo, OTHER, thisWed, NOW)).unavailable;

      const moved = await updateManualUnavailableAndReplan(repo, OWNER, a.unavailable_id, { start: kst("09", "19:00"), end: kst("09", "19:30") }, NOW);
      expect(moved.unavailable).toMatchObject({ unavailable_id: a.unavailable_id, end: kst("09", "19:30") });
      expect(firstStartOn(moved.schedule, "09")).toBe(kst("09", "19:30"));
      expect((await repo.listManualUnavailable(OWNER)).map((w) => w.unavailable_id)).toEqual([a.unavailable_id, b.unavailable_id]);

      const removed = await deleteManualUnavailableAndReplan(repo, OWNER, a.unavailable_id, NOW);
      expect(removed.unavailable.unavailable_id).toBe(a.unavailable_id);
      expect(firstStartOn(removed.schedule, "09")).toBe(kst("09", "19:00"));
      expect(await repo.listManualUnavailable(OWNER)).toEqual([b]);
      expect(await repo.listWeeklyAvailability(OWNER)).toHaveLength(1);
      expect(await repo.listManualUnavailable(OTHER)).toEqual([others]);

      // 다른 학생의 구간은 수정·삭제할 수 없음 (404), 그대로 남음
      await expect(updateManualUnavailableAndReplan(repo, OWNER, others.unavailable_id, thisWed, NOW)).rejects.toBeInstanceOf(NotFoundError);
      await expect(deleteManualUnavailableAndReplan(repo, OWNER, others.unavailable_id, NOW)).rejects.toBeInstanceOf(NotFoundError);
      expect(await repo.listManualUnavailable(OTHER)).toEqual([others]);
    });

    it("같은 날 19:30~20:30 외부 일정이 겹치면 20:30부터, 외부 일정만 취소하면 수동 예외대로 20시부터 배정", async () => {
      await addManualUnavailableAndReplan(repo, OWNER, thisWed, NOW);
      const withBusy = await saveCalendarBusyAndReplan(repo, OWNER, [{ start: kst("09", "19:30"), end: kst("09", "20:30") }], NOW);
      expect(firstStartOn(withBusy.schedule, "09")).toBe(kst("09", "20:30"));
      const cancelled = await saveCalendarBusyAndReplan(repo, OWNER, [], NOW);
      expect(firstStartOn(cancelled.schedule, "09")).toBe(kst("09", "20:00"));
    });

    it("재계획이 실패하면 추가되지 않고, 데모 초기화로 지워진다", async () => {
      await expect(addManualUnavailableAndReplan(failingReplanOnce(repo), OWNER, thisWed, NOW)).rejects.toThrow("재계획 실패 주입");
      expect(await repo.listManualUnavailable(OWNER)).toEqual([]);
      await addManualUnavailableAndReplan(repo, OWNER, thisWed, NOW);
      await repo.resetUserData(OWNER);
      expect(await repo.listManualUnavailable(OWNER)).toEqual([]);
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
      // 두 안의 배정에 나오는 과업 요약 — 적용 안 된 안에만 있는 과업도 화면이 그릴 수 있게
      expect(Object.keys(conflict.tasks).sort()).toEqual([...conflict.task_ids].sort());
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
      const again = await replan(repo, CORE, "MANUAL", NOW);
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

  describe("시험 종료 시각 → 최초 계획·재계획 (F01·F04·F09, #146)", () => {
    const EXAM = "owner-web-exam-end";
    const kst = (day: string, hhmm: string) => new Date(`2026-12-${day}T${hhmm}:00+09:00`).toISOString();
    const NOW = new Date(kst("13", "00:00"));
    /** 같은 학생의 두 시험(12/14)과 이후 시험(12/16, 종료 시각 미입력). 가용시간은 12/14 하루 0~22시(KST)만 */
    const setup = async () => {
      await repo.ensureUser(EXAM, "시험 종료 학생");
      const add = async (name: string, exam_date: string, exam_end_at?: string) => {
        const c = await repo.createCourse(EXAM, { name, exam_date, ...(exam_end_at ? { exam_end_at } : {}) });
        await submitExternalSource(repo, agent, EXAM, { course_id: c.course_id, kind: "SYLLABUS", text: `${name} Ch.1 ...` });
        return c;
      };
      const finance = await add("금융공학", "2026-12-14", "2026-12-14T11:15:00+09:00");
      const ai = await add("인공지능", "2026-12-14", "2026-12-14T15:15:00+09:00");
      const calc = await add("미적분", "2026-12-16");
      await repo.replaceAvailability(EXAM, [{ start: kst("14", "00:00"), end: kst("14", "22:00") }]);
      return { finance, ai, calc };
    };
    const futureOn14 = (v: ScheduleView) => v.blocks.filter((b) => b.start >= kst("14", "00:00") && b.start < kst("15", "00:00"));
    const firstStart = (v: ScheduleView) => futureOn14(v).map((b) => b.start).sort()[0];

    it("12/14 11:15·15:15에 끝나는 두 시험을 등록·다시 조회하면 최초 계획은 15:15까지 비우고 이후 시험 과목을 그 뒤에 배정", async () => {
      const { finance, ai, calc } = await setup();
      // 다시 조회한 값이 그대로 최초 계획 입력으로 들어감 (종료 시각 없는 과목은 빠짐 — 구현 가정)
      const ends = { [finance.course_id]: kst("14", "11:15"), [ai.course_id]: kst("14", "15:15") };
      expect(await repo.listExamEnds(EXAM)).toEqual(ends);
      expect((await loadReplanInput(repo, EXAM, NOW)).input.examEndByCourseId).toEqual(ends);

      const v = await buildInitialPlan(repo, agent, EXAM, undefined, NOW);
      expect(futureOn14(v).length).toBeGreaterThan(0);
      expect(firstStart(v)).toBe(kst("14", "15:15"));
      for (const b of v.blocks) expect(b.task.course_id).toBe(calc.course_id);
      // 시험이 끝난 두 과목은 시험일 이후로 배정되지 않고 보류 후보
      expect(v.holds.some((h) => h.task.course_id === finance.course_id)).toBe(true);
      expect(v.holds.some((h) => h.task.course_id === ai.course_id)).toBe(true);
    });

    it("가장 늦은 종료를 16:30으로 수정하면 재계획이 최신 값을 받아 16:30까지 비운다", async () => {
      const { ai, calc } = await setup();
      await buildInitialPlan(repo, agent, EXAM, undefined, NOW);
      const r = await updateCourseAndReplan(repo, EXAM, ai.course_id, { exam_end_at: "2026-12-14T16:30:00+09:00" }, NOW);
      expect(r.replanned).toBe(true);
      expect(r.exam_end_at).toBe(kst("14", "16:30"));
      expect(firstStart(r.schedule)).toBe(kst("14", "16:30"));
      expect(futureOn14(r.schedule).every((b) => b.task.course_id === calc.course_id)).toBe(true);
      // 저장된 배정도 같음
      expect((await repo.listScheduleBlocks(EXAM)).map((b) => b.start).sort()[0]).toBe(kst("14", "16:30"));
      // 같은 값을 다시 보내면 재계획하지 않음
      expect((await updateCourseAndReplan(repo, EXAM, ai.course_id, { exam_end_at: kst("14", "16:30") }, NOW)).replanned).toBe(false);
    });

    it("일부 과목의 종료 시각이 없으면 그 과목은 시험일을 비우지 않고(예시 시각 없음), 입력된 과목의 차단만 적용", async () => {
      const { finance, ai } = await setup();
      await buildInitialPlan(repo, agent, EXAM, undefined, NOW);
      // 가장 늦게 끝나는 인공지능의 종료 시각을 지움 → 금융공학 11:15까지만 비움
      const cleared = await updateCourseAndReplan(repo, EXAM, ai.course_id, { exam_end_at: null }, NOW);
      expect(cleared).toMatchObject({ replanned: true, exam_end_at: null });
      expect((await loadReplanInput(repo, EXAM, NOW)).input.examEndByCourseId).toEqual({ [finance.course_id]: kst("14", "11:15") });
      expect(firstStart(cleared.schedule)).toBe(kst("14", "11:15"));
      // 모두 지우면 기존 동작 그대로(시험일 0시부터 가용)
      const none = await updateCourseAndReplan(repo, EXAM, finance.course_id, { exam_end_at: null }, NOW);
      expect((await loadReplanInput(repo, EXAM, NOW)).input.examEndByCourseId).toEqual({});
      expect(firstStart(none.schedule)).toBe(kst("14", "00:00"));
    });

    /** 블록이 있는 과목은 미적분(12/16)뿐. 가용시간 12/14 하루 0~22시(KST)로 최초 계획을 세운 상태 */
    const setupPlanned = async () => {
      await repo.ensureUser(EXAM, "시험 종료 학생");
      const calc = await repo.createCourse(EXAM, { name: "미적분", exam_date: "2026-12-16" });
      await submitExternalSource(repo, agent, EXAM, { course_id: calc.course_id, kind: "SYLLABUS", text: "미적분 Ch.1 ..." });
      await repo.replaceAvailability(EXAM, [{ start: kst("14", "00:00"), end: kst("14", "22:00") }]);
      const v = await buildInitialPlan(repo, agent, EXAM, undefined, NOW);
      expect(firstStart(v)).toBe(kst("14", "00:00"));
      return { calc };
    };

    it("블록이 없는 과목의 종료 시각을 바꿔도 다른 과목에 블록이 있으면 재계획한다 (PR #224 리뷰)", async () => {
      const { calc } = await setupPlanned();
      // 계획 뒤에 등록한 과목 — 학습범위·블록 없음, 종료 시각 없이 등록했으므로 재계획 없음
      const added = await createCourseAndReplan(repo, EXAM, { name: "인공지능", exam_date: "2026-12-14" }, NOW);
      expect(added).toMatchObject({ exam_end_at: null, replanned: false, schedule: null });
      expect(await repo.courseHasTasks(EXAM, added.course.course_id)).toBe(false);

      const r = await updateCourseAndReplan(repo, EXAM, added.course.course_id, { exam_end_at: "2026-12-14T15:15:00+09:00" }, NOW);
      expect(r.replanned).toBe(true);
      expect(firstStart(r.schedule)).toBe(kst("14", "15:15"));
      expect(r.schedule.blocks.every((b) => b.task.course_id === calc.course_id)).toBe(true);
      expect((await repo.listScheduleBlocks(EXAM)).map((b) => b.start).sort()[0]).toBe(kst("14", "15:15"));
    });

    it("종료 시각을 넣어 과목을 등록하면 다른 과목의 기존 배정을 재계획해 시험 시간을 비운다 (PR #224 리뷰)", async () => {
      await setupPlanned();
      const r = await createCourseAndReplan(repo, EXAM, { name: "인공지능", exam_date: "2026-12-14", exam_end_at: "2026-12-14T15:15:00+09:00" }, NOW);
      expect(r).toMatchObject({ exam_end_at: kst("14", "15:15"), replanned: true });
      expect(firstStart(r.schedule!)).toBe(kst("14", "15:15"));
      expect((await repo.listScheduleBlocks(EXAM)).map((b) => b.start).sort()[0]).toBe(kst("14", "15:15"));
    });

    it("블록이 하나도 없으면 종료 시각을 넣어 등록해도 재계획하지 않는다", async () => {
      await repo.ensureUser(EXAM, "시험 종료 학생");
      const r = await createCourseAndReplan(repo, EXAM, { name: "인공지능", exam_date: "2026-12-14", exam_end_at: "2026-12-14T15:15:00+09:00" }, NOW);
      expect(r).toMatchObject({ exam_end_at: kst("14", "15:15"), replanned: false, schedule: null });
      expect(await repo.listExamEnds(EXAM)).toEqual({ [r.course.course_id]: kst("14", "15:15") });
    });

    it("종료 시각이 있는 과목을 지우면 재계획해 비워 둔 시험일 시간을 다시 쓴다. 종료 시각이 없던 과목은 재계획 없음 (PR #224 리뷰)", async () => {
      await setupPlanned();
      const ai = await createCourseAndReplan(repo, EXAM, { name: "인공지능", exam_date: "2026-12-14", exam_end_at: "2026-12-14T15:15:00+09:00" }, NOW);
      const plain = await repo.createCourse(EXAM, { name: "금융공학", exam_date: "2026-12-14" });

      const keep = await deleteCourse(repo, EXAM, plain.course_id, NOW);
      expect(keep.replanned).toBe(false);
      expect(firstStart(keep.schedule)).toBe(kst("14", "15:15"));

      const freed = await deleteCourse(repo, EXAM, ai.course.course_id, NOW);
      expect(freed.replanned).toBe(true);
      expect(firstStart(freed.schedule)).toBe(kst("14", "00:00"));
      expect((await repo.listScheduleBlocks(EXAM)).map((b) => b.start).sort()[0]).toBe(kst("14", "00:00"));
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
      const results = await Promise.allSettled([replan(repo, OWNER, "MANUAL", at("08:00")), replan(repo, OWNER, "MANUAL", at("08:00")), replan(repo, OWNER, "MANUAL", at("08:00"))]);
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);

      const blocks = await repo.listScheduleBlocks(OWNER);
      const holds = await repo.listHoldCandidates(OWNER);
      expect(holds.length).toBeGreaterThan(0);
      expect(new Set(holds.map((h) => h.task_id)).size).toBe(holds.length);
      expectNoOverlap(blocks);

      // 이어서 순차로 한 번 더 한 결과와 같음 (배정 한 벌)
      const sequential = await replan(repo, OWNER, "MANUAL", at("08:00"));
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
      expect(slotsOf(blocks)).toEqual(slotsOf((await replan(repo, OWNER, "MANUAL", at("08:00"))).blocks));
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

describe("실행 중 세션 보호 판정 (#70)", () => {
  const now = new Date("2026-12-01T12:00:00.000Z");
  const ago = (min: number) => new Date(now.getTime() - min * 60_000).toISOString();

  it("마지막 이벤트가 방치 기준 안이면 보호하고, 넘으면 보호하지 않음 (RUNNING·PAUSED 공통)", () => {
    const r = activeSessionProtection(
      [
        { task_id: "fresh-run", status: "RUNNING", last_event_at: ago(STALE_SESSION_MINUTES) },
        { task_id: "fresh-pause", status: "PAUSED", last_event_at: ago(10) },
        { task_id: "stale-run", status: "RUNNING", last_event_at: ago(STALE_SESSION_MINUTES + 1) },
        { task_id: "stale-pause", status: "PAUSED", last_event_at: ago(STALE_SESSION_MINUTES + 1) },
      ],
      [],
      now,
    );
    expect(r.protectedTaskIds).toEqual(["fresh-run", "fresh-pause"]);
  });

  it("앞으로의 배정 없이 RUNNING인 세션만 지금부터 공부 중인 시간으로 봄", () => {
    const r = activeSessionProtection(
      [
        { task_id: "overtime", status: "RUNNING", last_event_at: ago(70) },
        { task_id: "in-block", status: "RUNNING", last_event_at: ago(5) },
        { task_id: "paused", status: "PAUSED", last_event_at: ago(5) },
      ],
      [{ task_id: "in-block" }],
      now,
    );
    expect(r.studying).toEqual([
      { task_id: "overtime", start: now.toISOString(), end: new Date(now.getTime() + RUNNING_SESSION_BUSY_MINUTES * 60_000).toISOString() },
    ]);
  });
});

describe("기출 직접 입력 형식 (#228, DB 없음)", () => {
  it("예상 시간 나누기: 60분 이하는 그대로, 넘으면 10분 단위로 고르게 (90 → 50+40, 180 → 60·60·60)", () => {
    expect(splitExamMinutes(30)).toEqual([30]);
    expect(splitExamMinutes(60)).toEqual([60]);
    expect(splitExamMinutes(90)).toEqual([50, 40]);
    expect(splitExamMinutes(130)).toEqual([50, 40, 40]);
    expect(splitExamMinutes(180)).toEqual([60, 60, 60]);
  });

  it("기출 한 회분 = 문제 자료 1개 + 과목 전체 중단원에 연결된 문항 (공통 계약 그대로)", () => {
    let n = 0;
    const r = examAsProblemSet("c1", "2025 기말", 60, ["u1", "u2"], (p) => `${p}${++n}`);
    expect(r.problemSet).toEqual({ problem_set_id: "ps1", course_id: "c1", label: "2025 기말", question_range_raw: "전체 · 60분" });
    expect(r.questions).toEqual([{ question_id: "q2", problem_set_id: "ps1", label: "전체", unit_ids: ["u1", "u2"] }]);
  });

  it("최초 계획 옵션: 대상 과목의 기출만, 조각 순서대로 시간을 붙이고 형식이 다르면 기본 문항 시간", () => {
    const ctx = {
      problemSets: [{ problem_set_id: "ps1", course_id: "c1", label: "A", question_range_raw: "전체 · 90분" }, { problem_set_id: "ps2", course_id: "c1", label: "B", question_range_raw: "x" }],
      questions: [
        { question_id: "qb", problem_set_id: "ps1", label: "2/2", unit_ids: ["u1"] },
        { question_id: "qa", problem_set_id: "ps1", label: "1/2", unit_ids: ["u1"] },
        { question_id: "qc", problem_set_id: "ps2", label: "1", unit_ids: ["u1"] },
      ],
    };
    const exams = [
      { problem_set_id: "ps1", course_id: "c1", label: "A", estimated_minutes: 90 },
      { problem_set_id: "ps2", course_id: "c1", label: "B", estimated_minutes: 120 },
      { problem_set_id: "ps9", course_id: "c9", label: "다른 과목", estimated_minutes: 60 },
    ];
    expect(examOptions(ctx, exams)).toEqual({
      exam_set_ids: ["ps1", "ps2"],
      question_minutes: [{ question_id: "qa", estimated_minutes: 50 }, { question_id: "qb", estimated_minutes: 40 }],
    });
    expect(examOptions(ctx, [])).toEqual({});
  });
});
