/**
 * 저장소 계층 테스트 — 테스트용 DB(TEST_DATABASE_URL) 사용. 명세 §10.2 사례를 이름에 그대로 씁니다.
 */
import { applyProgress, type Course, type Task } from "@swan/contracts";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { Prisma } from "../src/generated/prisma/client";
import {
  ConflictError,
  CourseNotDeletableError,
  createRepository,
  NotFoundError,
  PlanValidationError,
  type PlanAdditions,
  RequestIdReusedError,
  ReviewBlockError,
  ScopeNotDeletableError,
  SourceNotReplaceableError,
} from "../src/repository";
import { COURSE_NAME_MAX, CourseCreate, CourseUpdate } from "../src/types";
import { InvalidTimerTransitionError } from "../src/timer";
import { createTestDb, testDbUrl, truncateAll } from "./helpers";

const OWNER = "owner-a";
const OTHER = "owner-b";

describe.skipIf(!testDbUrl)("저장소 계층 (테스트 DB)", () => {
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

  const task = (id: string, extra: Partial<Task> = {}): Task => ({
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
    ...extra,
  });

  const plan = (): PlanAdditions => ({
    chapters: [{ chapter_id: "ch1", course_id: course.course_id, name: "Ch.3 파생상품" }],
    units: [
      { unit_id: "u1", chapter_id: "ch1", name: "바이노미얼 모델", display_order: 1 },
      { unit_id: "u2", chapter_id: "ch1", name: "블랙-숄즈 모형", display_order: 2 },
    ],
    problemSets: [{ problem_set_id: "ps1", course_id: course.course_id, label: "2025년 기출", question_range_raw: "3-5" }],
    questions: ["3", "4", "5"].map((n) => ({ question_id: `q${n}`, problem_set_id: "ps1", label: n, unit_ids: ["u2", "u1"] })),
    tasks: [
      task("t-learn"),
      task("t-recall", {
        activity: "RECALL",
        required_unit_ids: ["u1", "u2"],
        items: [
          { item_id: "i-q5", task_id: "t-recall", scope_ref: { kind: "QUESTION", id: "q5" }, order: 1 },
          { item_id: "i-q3", task_id: "t-recall", scope_ref: { kind: "QUESTION", id: "q3" }, order: 0 },
        ],
      }),
      task("t-review", { activity: "REVIEW", review_anchor_task_id: "t-learn" }),
    ],
    taskMeta: ["t-learn", "t-recall", "t-review"].map((task_id) => ({ task_id, estimated_minutes: 60, instruction_text: "2025년 기출 3–5번 풀이", rationale: null })),
  });

  describe("2·3·4·7번 저장", () => {
    it("과목을 등록하는 사용자: course_id는 코드가 생성하고 공통 Course로 돌려준다", async () => {
      expect(course.course_id).toMatch(/^course_/);
      expect(await repo.listCourses(OWNER)).toEqual([course]);
      expect(await repo.listCourses(OTHER)).toEqual([]);
    });

    it("직접·간접 입력을 결합: 저장한 공통 스키마가 순서까지 그대로 돌아온다", async () => {
      const saved = await repo.savePlanAdditions(OWNER, plan());
      expect(saved.questions.find((q) => q.question_id === "q5")?.unit_ids).toEqual(["u2", "u1"]);
      const recall = saved.tasks.find((t) => t.task_id === "t-recall")!;
      expect(recall.required_unit_ids).toEqual(["u1", "u2"]);
      expect(recall.items.map((i) => i.item_id)).toEqual(["i-q3", "i-q5"]);
      expect(saved.tasks.find((t) => t.task_id === "t-review")?.review_anchor_task_id).toBe("t-learn");
      expect(saved.tasks.every((t) => t.remaining_percent === 100)).toBe(true);
      expect(await repo.loadPlanData(OWNER)).toEqual(saved);
    });

    it("문항·과업의 단원 ID가 중복돼도 500이 아니라 순서를 지키며 하나로 합쳐 저장한다 (#122)", async () => {
      const p = plan();
      p.questions = p.questions!.map((q) => (q.question_id === "q5" ? { ...q, unit_ids: ["u2", "u1", "u2"] } : q));
      p.tasks = p.tasks!.map((t) => (t.task_id === "t-recall" ? { ...t, required_unit_ids: ["u1", "u1", "u2"] } : t));
      const saved = await repo.savePlanAdditions(OWNER, p);
      expect(saved.questions.find((q) => q.question_id === "q5")?.unit_ids).toEqual(["u2", "u1"]);
      expect(saved.tasks.find((t) => t.task_id === "t-recall")?.required_unit_ids).toEqual(["u1", "u2"]);
    });

    it("달력에 없는 시험일(2026-02-30·2026-13-01)은 다른 날짜로 저장하지 않고 400 검증 에러, 윤년 2월 29일은 통과 (#76)", async () => {
      for (const exam_date of ["2026-02-30", "2026-13-01", "2026-02-29"]) {
        const err = await repo.createCourse(OWNER, { name: "확률론", exam_date }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(z.ZodError);
        expect((err as z.ZodError).issues[0]?.path).toEqual(["exam_date"]);
        await expect(repo.updateCourse(OWNER, course.course_id, { exam_date })).rejects.toBeInstanceOf(z.ZodError);
      }
      expect((await repo.listCourses(OWNER)).map((c) => c.exam_date)).toEqual([course.exam_date]);
      expect((await repo.createCourse(OWNER, { name: "윤년", exam_date: "2028-02-29" })).exam_date).toBe("2028-02-29");
    });

    it("다른 과목의 범위가 섞이면 validatePlanData에서 거부하고 아무것도 저장하지 않는다", async () => {
      const other = await repo.createCourse(OWNER, { name: "선형대수", exam_date: "2026-12-12" });
      const p = plan();
      p.tasks = [task("t-x", { course_id: other.course_id })];
      p.taskMeta = [{ task_id: "t-x", estimated_minutes: 30, instruction_text: "x" }];
      await expect(repo.savePlanAdditions(OWNER, p)).rejects.toThrow(PlanValidationError);
      expect((await repo.loadPlanData(OWNER)).chapters).toEqual([]);
    });

    it("다른 사용자의 과목에는 저장할 수 없다", async () => {
      await expect(repo.savePlanAdditions(OTHER, plan())).rejects.toThrow(PlanValidationError);
    });

    it("U5 제외 필드가 들어오면 zod에서 거부", async () => {
      const p = plan();
      (p.units as object[]).push({ unit_id: "u3", chapter_id: "ch1", name: "VaR", display_order: 3, prior_studied: true });
      await expect(repo.savePlanAdditions(OWNER, p)).rejects.toThrow();
    });

    it("블록마다 예상시간·수행 지침이 있어야 저장", async () => {
      const p = plan();
      p.taskMeta = p.taskMeta!.slice(1);
      await expect(repo.savePlanAdditions(OWNER, p)).rejects.toThrow(PlanValidationError);
    });
  });

  describe("수행률·메모 (F07)", () => {
    beforeEach(async () => {
      await repo.savePlanAdditions(OWNER, plan());
    });

    const submit = (request_id: string, progress_percent: number, note: string | null = null) =>
      repo.submitProgress(OWNER, { request_id, task_id: "t-recall", progress_percent, note });

    it("처음 블록을 70% 수행하고 종료 → 잔여율 100→30, 메모는 같은 블록에 유지", async () => {
      const r = await submit("req-000001", 70, "5번의 마지막 계산을 다시 볼 것");
      expect(r.task.remaining_percent).toBe(30);
      expect(r.task.resume_note).toBe("5번의 마지막 계산을 다시 볼 것");
      expect(r.record).toMatchObject({ remaining_before: 100, remaining_after: 30, progress_percent: 70 });
    });

    it("잔여 30%인 블록을 이어서 50% 수행 → 30→15, 메모를 비워 보내도 기존 메모 유지", async () => {
      await submit("req-000001", 70, "5번 마지막 계산");
      const r = await submit("req-000002", 50);
      expect(r.task.remaining_percent).toBe(15);
      expect(r.task.resume_note).toBe("5번 마지막 계산");
    });

    it("현재 잔여분을 100% 수행하고 종료 → 잔여율 0(완료), 이후 수행률은 받지 않는다", async () => {
      await submit("req-000001", 70);
      expect((await submit("req-000002", 100)).task.remaining_percent).toBe(0);
      await expect(submit("req-000003", 10)).rejects.toThrow(ConflictError);
    });

    it("0% 수행 응답은 잔여량 유지 (완료 아님)", async () => {
      await submit("req-000001", 70);
      const r = await submit("req-000002", 0);
      expect(r.task.remaining_percent).toBe(30);
    });

    it("같은 수행 응답은 한 번만 적용 (§8.7)", async () => {
      const first = await submit("req-000001", 70);
      const again = await submit("req-000001", 70);
      expect(again.duplicate).toBe(true);
      expect(again.task.remaining_percent).toBe(30);
      expect(again.record.record_id).toBe(first.record.record_id);
      expect(await repo.listProgressRecords(OWNER)).toHaveLength(1);
    });

    it("같은 요청 ID로 내용이 다른 응답이 오면 무시하지 않고 충돌로 알린다", async () => {
      await submit("req-000001", 70, "메모");
      await expect(submit("req-000001", 50, "메모")).rejects.toThrow(ConflictError);
      expect((await repo.listProgressRecords(OWNER)).map((r) => r.progress_percent)).toEqual([70]);
    });

    it("동시에 들어온 같은 응답도 한 번만 적용", async () => {
      const results = await Promise.all([submit("req-000009", 50), submit("req-000009", 50)]);
      expect(results.map((r) => r.task.remaining_percent)).toEqual([50, 50]);
      expect(await repo.listProgressRecords(OWNER)).toHaveLength(1);
    });

    it("같은 세션에 다른 request_id로 수행률을 다시 내면 ConflictError (삽입 전 확인), 잔여율은 처음 응답만 반영", async () => {
      const s = await repo.startSession(OWNER, { task_id: "t-recall", at: "2026-12-01T10:00:00Z" });
      await repo.applyTimerEvent(OWNER, s.session_id, "END", "2026-12-01T10:30:00Z");
      await repo.submitProgress(OWNER, { request_id: "req-sess-1", task_id: "t-recall", session_id: s.session_id, progress_percent: 70 });
      await expect(
        repo.submitProgress(OWNER, { request_id: "req-sess-2", task_id: "t-recall", session_id: s.session_id, progress_percent: 10 }),
      ).rejects.toThrow("이 세션에는 이미 수행률이 기록됐습니다");
      expect((await repo.loadPlanData(OWNER)).tasks.find((t) => t.task_id === "t-recall")?.remaining_percent).toBe(30);
      expect(await repo.listProgressRecords(OWNER, "t-recall")).toHaveLength(1);
    });

    it("소수 4자리 잔여율이 DB를 거쳐도 applyProgress 결과와 같다", async () => {
      let expected = 100;
      for (let i = 0; i < 6; i++) {
        expected = applyProgress(expected, 33);
        const r = await submit(`req-prec-${i}`, 33);
        expect(r.task.remaining_percent).toBe(expected);
      }
      expect(expected).not.toBe(Math.round(expected)); // 실제로 소수가 생긴 경우를 검사
    });

    it("1%p 정수만 허용", async () => {
      await expect(submit("req-000001", 70.5)).rejects.toThrow();
      await expect(submit("req-000002", 101)).rejects.toThrow();
    });

    it("수행률을 기록해도 블록 목록 순서는 저장한 순서 그대로 (ID 사전순이 아님)", async () => {
      const ids = ["t-z", "t-m", "t-a"];
      await repo.savePlanAdditions(OWNER, {
        tasks: ids.map((id) => task(id)),
        taskMeta: ids.map((task_id) => ({ task_id, estimated_minutes: 30, instruction_text: "x" })),
      });
      await repo.submitProgress(OWNER, { request_id: "req-order-1", task_id: "t-z", progress_percent: 50 });
      const order = (await repo.loadPlanData(OWNER)).tasks.map((t) => t.task_id).filter((id) => ids.includes(id));
      expect(order).toEqual(ids);
    });

    it("메모만 수정 → 잔여율은 바뀌지 않는다", async () => {
      await submit("req-000001", 70);
      const t = await repo.updateResumeNote(OWNER, "t-recall", "4번부터");
      expect(t).toMatchObject({ remaining_percent: 30, resume_note: "4번부터" });
    });

    it("메모만 수정 → 수행률 기록이 새로 생기지 않는다", async () => {
      await submit("req-000001", 70);
      expect(await repo.listProgressRecords(OWNER, "t-recall")).toHaveLength(1);
      const t = await repo.updateResumeNote(OWNER, "t-recall", "4번부터");
      expect(t.remaining_percent).toBe(30);
      expect(await repo.listProgressRecords(OWNER, "t-recall")).toHaveLength(1);
    });

    it("메모를 빈 문자열·공백으로 수정하면 null로 지워진다", async () => {
      await repo.updateResumeNote(OWNER, "t-recall", "4번부터");
      expect((await repo.updateResumeNote(OWNER, "t-recall", "")).resume_note).toBeNull();
      await repo.updateResumeNote(OWNER, "t-recall", "4번부터");
      expect((await repo.updateResumeNote(OWNER, "t-recall", "   ")).resume_note).toBeNull();
      await repo.updateResumeNote(OWNER, "t-recall", "4번부터");
      expect((await repo.updateResumeNote(OWNER, "t-recall", null)).resume_note).toBeNull();
    });

    it("다른 사용자의 블록 메모는 수정할 수 없다 (NotFoundError), 원래 메모는 그대로", async () => {
      await repo.updateResumeNote(OWNER, "t-recall", "내 메모");
      await expect(repo.updateResumeNote(OTHER, "t-recall", "남의 메모")).rejects.toThrow(NotFoundError);
      const t = (await repo.loadPlanData(OWNER)).tasks.find((x) => x.task_id === "t-recall");
      expect(t?.resume_note).toBe("내 메모");
    });

    it("메모 2,000자는 저장, 2,001자는 거부", async () => {
      const ok = "가".repeat(2000);
      expect((await repo.updateResumeNote(OWNER, "t-recall", ok)).resume_note).toBe(ok);
      await expect(repo.updateResumeNote(OWNER, "t-recall", "가".repeat(2001))).rejects.toThrow();
      const t = (await repo.loadPlanData(OWNER)).tasks.find((x) => x.task_id === "t-recall");
      expect(t?.resume_note).toBe(ok);
    });

    it("메모를 수정해도 지난 수행률 기록의 메모 원문은 그대로 (과거 실행 기록이 사라지지 않는다)", async () => {
      await submit("req-000001", 70, "3번까지");
      const t = await repo.updateResumeNote(OWNER, "t-recall", "4번부터");
      expect(t.resume_note).toBe("4번부터");
      const records = await repo.listProgressRecords(OWNER, "t-recall");
      expect(records.map((r) => r.note)).toEqual(["3번까지"]);
    });

    it("메모를 수정한 뒤 메모 없는 수행률을 제출해도 수정한 메모가 유지된다", async () => {
      await submit("req-000001", 70, "3번까지");
      await repo.updateResumeNote(OWNER, "t-recall", "4번부터");
      const r = await submit("req-000002", 50);
      expect(r.task).toMatchObject({ remaining_percent: 15, resume_note: "4번부터" });
    });

    it("다른 사용자의 블록에는 적용할 수 없다", async () => {
      await expect(repo.submitProgress(OTHER, { request_id: "req-000001", task_id: "t-recall", progress_percent: 10 })).rejects.toThrow(NotFoundError);
    });
  });

  describe("실행 세션·타이머 (F06)", () => {
    beforeEach(async () => {
      await repo.savePlanAdditions(OWNER, plan());
    });
    const at = (m: number) => new Date(Date.UTC(2026, 11, 1, 10, m)).toISOString();

    it("정지 시간 제외, 타이머 종료 ≠ 100% 완료, 세션당 수행률 하나", async () => {
      const s = await repo.startSession(OWNER, { task_id: "t-learn", at: at(0) });
      await expect(repo.startSession(OWNER, { task_id: "t-learn", at: at(1) })).rejects.toThrow(ConflictError);
      await repo.applyTimerEvent(OWNER, s.session_id, "PAUSE", at(20));
      await repo.applyTimerEvent(OWNER, s.session_id, "RESUME", at(30));

      // 종료 전에는 수행률을 받지 않음
      await expect(
        repo.submitProgress(OWNER, { request_id: "req-ses-1", task_id: "t-learn", session_id: s.session_id, progress_percent: 70 }),
      ).rejects.toThrow(ConflictError);

      const ended = await repo.applyTimerEvent(OWNER, s.session_id, "END", at(55));
      expect(ended).toMatchObject({ status: "ENDED", active_seconds: 45 * 60 });
      expect((await repo.loadPlanData(OWNER)).tasks.find((t) => t.task_id === "t-learn")?.remaining_percent).toBe(100);

      await repo.submitProgress(OWNER, { request_id: "req-ses-1", task_id: "t-learn", session_id: s.session_id, progress_percent: 70 });
      await expect(
        repo.submitProgress(OWNER, { request_id: "req-ses-2", task_id: "t-learn", session_id: s.session_id, progress_percent: 10 }),
      ).rejects.toThrow(ConflictError);
      expect(await repo.sessionTotals(OWNER)).toEqual({ "t-learn": 45 * 60 });
    });

    it("같은 블록에 타이머 시작이 동시에 2번 오면 하나만 RUNNING, 다른 하나는 ConflictError (#73)", async () => {
      const results = await Promise.allSettled([
        repo.startSession(OWNER, { task_id: "t-learn", at: at(0) }),
        repo.startSession(OWNER, { task_id: "t-learn", at: at(0) }),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rejected = results.filter((r) => r.status === "rejected");
      expect(rejected).toHaveLength(1);
      expect(rejected[0]!.reason).toBeInstanceOf(ConflictError);
      expect(await db.executionSession.count({ where: { task_id: "t-learn", status: { not: "ENDED" } } })).toBe(1);
    });

    it("END와 PAUSE가 동시에 와도 종료한 세션은 PAUSED로 되돌아가지 않는다 (#73)", async () => {
      for (let i = 0; i < 10; i++) {
        const s = await repo.startSession(OWNER, { task_id: "t-learn", at: at(0) });
        const [end, pause] = await Promise.allSettled([
          repo.applyTimerEvent(OWNER, s.session_id, "END", at(30)),
          // 시각을 달리 둬 이벤트 정렬이 결정적이게 함 (PAUSE가 먼저 적용되면 START·PAUSE·END)
          repo.applyTimerEvent(OWNER, s.session_id, "PAUSE", at(20)),
        ]);
        expect(end.status).toBe("fulfilled");
        const final = await repo.getSession(OWNER, s.session_id);
        expect(final.status).toBe("ENDED");
        // 저장된 이벤트 = 성공한 요청과 일치 (PAUSE가 END 뒤에 오면 거부, 앞에 오면 둘 다 기록)
        if (pause.status === "rejected") {
          expect(pause.reason).toBeInstanceOf(InvalidTimerTransitionError);
          expect(final.events.map((e) => e.type)).toEqual(["START", "END"]);
        } else {
          expect(final.events.map((e) => e.type)).toEqual(["START", "PAUSE", "END"]);
        }
      }
    });

    it("진행 중 세션 두 개를 끝내도 실제 학습시간이 두 번 합산되지 않는다 (§9-3, #73)", async () => {
      for (let i = 0; i < 10; i++) {
        const results = await Promise.allSettled([
          repo.startSession(OWNER, { task_id: "t-learn", at: at(0) }),
          repo.startSession(OWNER, { task_id: "t-learn", at: at(0) }),
        ]);
        for (const r of results) {
          if (r.status === "fulfilled") await repo.applyTimerEvent(OWNER, r.value.session_id, "END", at(30));
        }
      }
      // 시작이 10번 성공(매번 하나) → 세션당 30분씩, 같은 시간대가 두 번 들어가지 않음
      expect(await repo.sessionTotals(OWNER)).toEqual({ "t-learn": 10 * 30 * 60 });
      expect(await db.executionSession.count({ where: { task_id: "t-learn" } })).toBe(10);
    });

    it("DB 안전장치: 같은 Task에 ENDED가 아닌 세션을 직접 두 개 넣으면 유일 제약 위반, ENDED 세션은 여러 개 가능", async () => {
      const row = (id: string, status: "RUNNING" | "PAUSED" | "ENDED") => ({
        session_id: id,
        task_id: "t-learn",
        status,
        started_at: new Date(at(0)),
        ended_at: status === "ENDED" ? new Date(at(10)) : null,
      });
      await db.executionSession.create({ data: row("ses-end-1", "ENDED") });
      await db.executionSession.create({ data: row("ses-end-2", "ENDED") });
      await db.executionSession.create({ data: row("ses-run-1", "RUNNING") });
      const err = await db.executionSession.create({ data: row("ses-pause-1", "PAUSED") }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
      expect((err as Prisma.PrismaClientKnownRequestError).code).toBe("P2002");
      // 다른 Task에는 진행 중 세션을 따로 둘 수 있음
      await db.executionSession.create({ data: { ...row("ses-run-2", "RUNNING"), task_id: "t-recall" } });
    });
  });

  describe("과목 수정·삭제 (F01, #80)", () => {
    const counts = async () => ({
      course: await db.course.count(),
      chapter: await db.chapter.count(),
      unit: await db.studyUnit.count(),
      problemSet: await db.problemSet.count(),
      question: await db.questionItem.count(),
      questionUnit: await db.questionItemUnit.count(),
      source: await db.externalSource.count(),
      task: await db.task.count(),
      block: await db.scheduleBlock.count(),
      session: await db.executionSession.count(),
      timerEvent: await db.timerEvent.count(),
      progress: await db.progressRecord.count(),
    });
    /** 블록 없이 학습범위·문제 자료·원문만 있는 상태 (최초 계획 전) */
    const scopeOnly = (): PlanAdditions => {
      const { tasks: _t, taskMeta: _m, ...rest } = plan();
      return rest;
    };
    const deleteError = async (courseId = course.course_id) => {
      const err = await repo.deleteCourse(OWNER, courseId).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CourseNotDeletableError);
      expect(err).toBeInstanceOf(ConflictError);
      return err as CourseNotDeletableError;
    };

    it("과목 수정: 보낸 필드만 바뀌고 수정 전·후 값을 돌려준다", async () => {
      const r = await repo.updateCourse(OWNER, course.course_id, { exam_date: "2026-12-02" });
      expect(r.before).toEqual(course);
      expect(r.course).toEqual({ ...course, exam_date: "2026-12-02" });
      expect(await repo.getCourse(OWNER, course.course_id)).toEqual(r.course);
      const r2 = await repo.updateCourse(OWNER, course.course_id, { name: "금융공학 II", priority_level: "LOW" });
      expect(r2.course).toEqual({ ...course, exam_date: "2026-12-02", name: "금융공학 II", priority_level: "LOW" });
    });

    it("이름만 수정해도 과목 중요도는 그대로 (CourseInput.partial()의 기본값 NORMAL이 끼어들지 않음)", async () => {
      expect(course.priority_level).toBe("HIGH");
      const r = await repo.updateCourse(OWNER, course.course_id, { name: "금융공학 II" });
      expect(r.course).toMatchObject({ name: "금융공학 II", priority_level: "HIGH", exam_date: "2026-12-10" });
    });

    it("CourseUpdate: 빈 객체·알 수 없는 키(course_id)·null·형식 아닌 시험일·빈 이름·100자 넘는 이름·잘못된 중요도는 거부", async () => {
      expect(CourseUpdate.safeParse({ name: "x" }).data).toEqual({ name: "x" });
      for (const bad of [{}, { course_id: "c" }, { name: "x", owner_id: OTHER }, { name: null }, { exam_date: "2026/12/02" }, { name: "  " }, { name: "가".repeat(101) }, { priority_level: "URGENT" }]) {
        expect(CourseUpdate.safeParse(bad).success).toBe(false);
      }
      await expect(repo.updateCourse(OWNER, course.course_id, {} as CourseUpdate)).rejects.toThrow();
      // #278: 과목명 상한은 등록·수정 모두 (앞뒤 공백을 뺀 길이)
      expect(CourseCreate.safeParse({ name: "가".repeat(COURSE_NAME_MAX + 1), exam_date: "2026-12-10" }).success).toBe(false);
      expect(CourseCreate.safeParse({ name: ` ${"가".repeat(COURSE_NAME_MAX)} `, exam_date: "2026-12-10" }).success).toBe(true);
      await expect(repo.updateCourse(OWNER, course.course_id, { name: "가".repeat(COURSE_NAME_MAX + 1) })).rejects.toThrow();
      expect(await repo.getCourse(OWNER, course.course_id)).toEqual(course);
    });

    it("다른 사용자의 과목은 수정·삭제할 수 없다 (NotFoundError), 원래 값 그대로", async () => {
      await expect(repo.updateCourse(OTHER, course.course_id, { name: "남의 과목" })).rejects.toThrow(NotFoundError);
      await expect(repo.deleteCourse(OTHER, course.course_id)).rejects.toThrow(NotFoundError);
      await expect(repo.updateCourse(OWNER, "course_없음", { name: "x" })).rejects.toThrow(NotFoundError);
      await expect(repo.deleteCourse(OWNER, "course_없음")).rejects.toThrow(NotFoundError);
      expect(await repo.getCourse(OWNER, course.course_id)).toEqual(course);
    });

    it("블록이 없는 과목 삭제: 학습범위·문제 자료·원문이 함께 지워지고 다른 과목은 그대로", async () => {
      await repo.savePlanAdditions(OWNER, scopeOnly());
      await repo.saveExternalSource(OWNER, course.course_id, "SYLLABUS", "Ch.3 파생상품");
      // 다른 과목: 학습범위 + 블록
      const other = await repo.createCourse(OWNER, { name: "선형대수", exam_date: "2026-12-18" });
      await repo.savePlanAdditions(OWNER, {
        chapters: [{ chapter_id: "ch-la", course_id: other.course_id, name: "Ch.1 벡터공간" }],
        units: [{ unit_id: "u-la", chapter_id: "ch-la", name: "기저", display_order: 1 }],
        tasks: [{ ...task("t-la"), course_id: other.course_id, items: [{ item_id: "i-la", task_id: "t-la", scope_ref: { kind: "UNIT", id: "u-la" }, order: 0 }] }],
        taskMeta: [{ task_id: "t-la", estimated_minutes: 60, instruction_text: "학습" }],
      });
      await repo.saveExternalSource(OWNER, other.course_id, "SYLLABUS", "Ch.1 벡터공간");
      const before = await counts();

      expect(await repo.deleteCourse(OWNER, course.course_id)).toEqual(course);
      await expect(repo.getCourse(OWNER, course.course_id)).rejects.toThrow(NotFoundError);
      expect(await counts()).toEqual({
        ...before,
        course: before.course - 1,
        chapter: before.chapter - 1,
        unit: before.unit - 2,
        problemSet: before.problemSet - 1,
        question: before.question - 3,
        questionUnit: before.questionUnit - 6,
        source: before.source - 1,
      });
      const left = await repo.loadPlanData(OWNER);
      expect(left.courses).toEqual([other]);
      expect(left.tasks.map((t) => t.task_id)).toEqual(["t-la"]);
      // 다시 지우면 404
      await expect(repo.deleteCourse(OWNER, course.course_id)).rejects.toThrow(NotFoundError);
    });

    it("블록(계획)만 있고 실행하지 않은 과목은 삭제 거부(COURSE_HAS_BLOCKS): 블록·배정이 그대로", async () => {
      await repo.savePlanAdditions(OWNER, plan());
      await repo.replaceSchedule(OWNER, {
        now: "2026-12-01T00:00:00Z",
        blocks: [{ task_id: "t-learn", start: "2026-12-01T09:00:00Z", end: "2026-12-01T10:00:00Z", split_index: 0 }],
        holds: [{ task_id: "t-review", reason: "NO_CAPACITY" }],
      });
      const before = await counts();
      const err = await deleteError();
      expect(err.code).toBe("COURSE_HAS_BLOCKS");
      expect(err.counts).toEqual({ sessions: 0, progress_records: 0, tasks: 3 });
      expect(await counts()).toEqual(before);
      expect(await repo.listHoldCandidates(OWNER)).toHaveLength(1);
    });

    it("완료된 과업이 있는 과목은 삭제 거부(COURSE_HAS_RECORDS): 과거 실행 기록이 사라지지 않는다", async () => {
      await repo.savePlanAdditions(OWNER, plan());
      const s = await repo.startSession(OWNER, { task_id: "t-learn", at: "2026-12-01T09:00:00Z" });
      await repo.applyTimerEvent(OWNER, s.session_id, "END", "2026-12-01T09:40:00Z");
      await repo.submitProgress(OWNER, { request_id: "req-del-0001", task_id: "t-learn", session_id: s.session_id, progress_percent: 100 });
      const before = await counts();
      const err = await deleteError();
      expect(err.code).toBe("COURSE_HAS_RECORDS");
      expect(err.counts).toEqual({ sessions: 1, progress_records: 1, tasks: 3 });
      expect(await counts()).toEqual(before);
      expect(await repo.sessionTotals(OWNER)).toEqual({ "t-learn": 40 * 60 });
    });

    it("진행 중 세션만 있어도 삭제 거부 (COURSE_HAS_RECORDS)", async () => {
      await repo.savePlanAdditions(OWNER, plan());
      await repo.startSession(OWNER, { task_id: "t-learn", at: "2026-12-01T09:00:00Z" });
      expect((await deleteError()).code).toBe("COURSE_HAS_RECORDS");
      expect(await repo.getActiveSession(OWNER, "t-learn")).toMatchObject({ status: "RUNNING" });
    });

    it("세션 없이 기록한 수행률만 있어도 삭제 거부 (COURSE_HAS_RECORDS)", async () => {
      await repo.savePlanAdditions(OWNER, plan());
      await repo.submitProgress(OWNER, { request_id: "req-del-0002", task_id: "t-recall", session_id: null, progress_percent: 0 });
      const err = await deleteError();
      expect(err.code).toBe("COURSE_HAS_RECORDS");
      expect(err.counts).toMatchObject({ sessions: 0, progress_records: 1 });
      expect(await repo.listProgressRecords(OWNER)).toHaveLength(1);
    });

    it("saveExternalSource: 지워진 과목이면 NotFoundError", async () => {
      await repo.deleteCourse(OWNER, course.course_id);
      await expect(repo.saveExternalSource(OWNER, course.course_id, "SYLLABUS", "Ch.3")).rejects.toThrow(NotFoundError);
    });
  });

  describe("시험 종료 시각 (F01, #146 · DB 전용)", () => {
    const END = "2026-12-10T15:15:00+09:00";
    const END_UTC = "2026-12-10T06:15:00.000Z";

    it("등록 때 저장 → 다시 조회 → 수정 → null로 지우기, 공통 Course 응답 모양은 그대로", async () => {
      const c = await repo.createCourse(OWNER, { name: "인공지능", exam_date: "2026-12-10", exam_end_at: END });
      expect(c).toEqual({ course_id: c.course_id, name: "인공지능", exam_date: "2026-12-10", priority_level: "NORMAL" });
      // 종료 시각이 없는 과목(beforeEach의 금융공학)은 맵에 없음 — 예시 시각을 채우지 않음
      expect(await repo.listExamEnds(OWNER)).toEqual({ [c.course_id]: END_UTC });

      const r = await repo.updateCourse(OWNER, c.course_id, { exam_end_at: "2026-12-10T07:30:00Z" });
      expect(r).toMatchObject({ before_exam_end_at: END_UTC, exam_end_at: "2026-12-10T07:30:00.000Z" });
      expect(r.course).toEqual(c);
      // 이름만 바꾸면 종료 시각은 그대로
      expect((await repo.updateCourse(OWNER, c.course_id, { name: "AI" })).exam_end_at).toBe("2026-12-10T07:30:00.000Z");

      const cleared = await repo.updateCourse(OWNER, c.course_id, { exam_end_at: null });
      expect(cleared).toMatchObject({ before_exam_end_at: "2026-12-10T07:30:00.000Z", exam_end_at: null });
      expect(await repo.listExamEnds(OWNER)).toEqual({});
    });

    it("시험일과 한국 시각 날짜가 다르거나 그날 0시 이하·시간대 없음이면 거부하고 저장하지 않는다", async () => {
      for (const bad of ["2026-12-11T00:30:00+09:00", "2026-12-09T23:59:00+09:00", "2026-12-10T00:00:00+09:00", "2026-12-10T15:15:00"]) {
        await expect(repo.createCourse(OWNER, { name: "x", exam_date: "2026-12-10", exam_end_at: bad })).rejects.toBeInstanceOf(z.ZodError);
        await expect(repo.updateCourse(OWNER, course.course_id, { exam_end_at: bad })).rejects.toBeInstanceOf(z.ZodError);
      }
      // UTC로는 전날이어도 한국 시각으로 시험일이면 허용 (12/10 01:00 KST = 12/09 16:00Z)
      await repo.updateCourse(OWNER, course.course_id, { exam_end_at: "2026-12-09T16:00:00Z" });
      expect(await repo.listExamEnds(OWNER)).toEqual({ [course.course_id]: "2026-12-09T16:00:00.000Z" });
      expect((await repo.listCourses(OWNER)).length).toBe(1);
    });

    it("시험일만 바꾸면 저장된 종료 시각과 어긋나 거부, 함께 보내거나 null로 지우면 통과", async () => {
      await repo.updateCourse(OWNER, course.course_id, { exam_end_at: END });
      await expect(repo.updateCourse(OWNER, course.course_id, { exam_date: "2026-12-11" })).rejects.toBeInstanceOf(z.ZodError);
      expect(await repo.getCourse(OWNER, course.course_id)).toEqual(course);
      const moved = await repo.updateCourse(OWNER, course.course_id, { exam_date: "2026-12-11", exam_end_at: "2026-12-11T10:00:00+09:00" });
      expect(moved).toMatchObject({ course: { exam_date: "2026-12-11" }, exam_end_at: "2026-12-11T01:00:00.000Z" });
      const cleared = await repo.updateCourse(OWNER, course.course_id, { exam_date: "2026-12-12", exam_end_at: null });
      expect(cleared).toMatchObject({ course: { exam_date: "2026-12-12" }, exam_end_at: null });
    });

    it("다른 사용자의 종료 시각은 보이지 않는다", async () => {
      await repo.createCourse(OTHER, { name: "남의 과목", exam_date: "2026-12-10", exam_end_at: END });
      expect(await repo.listExamEnds(OWNER)).toEqual({});
      expect(Object.keys(await repo.listExamEnds(OTHER))).toHaveLength(1);
    });
  });

  describe("실라버스 파일 업로드 원본 (F02, #168)", () => {
    const pdf = { name: "강의계획서.pdf", mime_type: "application/pdf", size_bytes: 1234, sha256: "a".repeat(64) };
    const png = { name: "2쪽.png", mime_type: "image/png", size_bytes: 99, sha256: "b".repeat(64) };

    it("파일은 이름·형식·크기·해시만 순서대로 남기고, 텍스트·시험범위는 다듬어 저장(비면 null)", async () => {
      const id = await repo.saveSyllabusUpload(OWNER, course.course_id, { files: [pdf, png], text: "  ", exam_scope: " 기말고사 " });
      const row = await db.externalSource.findUniqueOrThrow({ where: { source_id: id }, include: { files: { orderBy: { position: "asc" } } } });
      expect(row).toMatchObject({ course_id: course.course_id, kind: "SYLLABUS", raw_text: null, exam_scope: "기말고사" });
      expect(row.files.map(({ source_id: _s, ...f }) => f)).toEqual([
        { position: 0, ...pdf },
        { position: 1, ...png },
      ]);
    });

    it("텍스트만 올려도 저장, 파일·텍스트가 모두 없으면 거부", async () => {
      const id = await repo.saveSyllabusUpload(OWNER, course.course_id, { files: [], text: "1주 오리엔테이션" });
      expect(await db.externalSource.findUniqueOrThrow({ where: { source_id: id } })).toMatchObject({ raw_text: "1주 오리엔테이션", exam_scope: null });
      await expect(repo.saveSyllabusUpload(OWNER, course.course_id, { files: [], text: " " })).rejects.toThrow("하나 이상");
      await expect(repo.saveSyllabusUpload(OWNER, course.course_id, { files: [{ ...pdf, sha256: "xyz" }] })).rejects.toThrow();
      expect(await db.externalSource.count()).toBe(1);
    });

    it("남의 과목이면 NotFoundError, 과목을 지우면 파일 기록도 함께 지워짐", async () => {
      await expect(repo.saveSyllabusUpload(OTHER, course.course_id, { files: [pdf] })).rejects.toThrow(NotFoundError);
      await repo.saveSyllabusUpload(OWNER, course.course_id, { files: [pdf] });
      await repo.deleteCourse(OWNER, course.course_id);
      expect(await db.externalSourceFile.count()).toBe(0);
      await expect(repo.saveSyllabusUpload(OWNER, course.course_id, { files: [pdf] })).rejects.toThrow(NotFoundError);
    });
  });

  describe("자료 재제출 교체 (F02·F03, #83)", () => {
    const syllabus = (tag: string, n = 2, courseId = course.course_id, kind: "SYLLABUS" | "PSEUDO_SYLLABUS" = "SYLLABUS") => ({
      kind,
      chapters: [{ chapter_id: `ch-${tag}`, course_id: courseId, name: `챕터 ${tag}` }],
      units: Array.from({ length: n }, (_, i) => ({ unit_id: `u-${tag}-${i + 1}`, chapter_id: `ch-${tag}`, name: `단원 ${tag}-${i + 1}`, display_order: i + 1 })),
    });
    const problems = (tag: string, unitIds: string[], courseId = course.course_id) => ({
      kind: "RECALL_PROBLEM_LIST" as const,
      problemSets: [{ problem_set_id: `ps-${tag}`, course_id: courseId, label: `기출 ${tag}`, question_range_raw: "1-2" }],
      questions: ["1", "2"].map((n) => ({ question_id: `q-${tag}-${n}`, problem_set_id: `ps-${tag}`, label: n, unit_ids: unitIds })),
    });
    const ids = async () => {
      const p = await repo.loadPlanData(OWNER);
      return {
        chapters: p.chapters.map((c) => c.chapter_id),
        units: p.units.map((u) => u.unit_id),
        problemSets: p.problemSets.map((x) => x.problem_set_id),
        questions: p.questions.map((q) => q.question_id).sort(),
      };
    };
    const replaceError = async (input: Parameters<typeof repo.replaceCourseSource>[2]) => {
      const err = await repo.replaceCourseSource(OWNER, course.course_id, input).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SourceNotReplaceableError);
      expect(err).toBeInstanceOf(ConflictError);
      return err as SourceNotReplaceableError;
    };
    /** 학습범위 + LEARN 블록 하나 (문제 자료 없음) */
    const scopeWithBlock = (): PlanAdditions => ({
      chapters: plan().chapters,
      units: plan().units,
      tasks: [task("t-learn")],
      taskMeta: [{ task_id: "t-learn", estimated_minutes: 60, instruction_text: "학습" }],
    });

    it("실라버스를 두 번 내면 단원은 마지막 한 벌만 남는다", async () => {
      const first = await repo.replaceCourseSource(OWNER, course.course_id, syllabus("a", 3));
      expect(first.removed).toEqual({ chapters: 0, units: 0, problem_sets: 0, questions: 0 });
      expect(first.kept_existing).toBe(false);
      const second = await repo.replaceCourseSource(OWNER, course.course_id, syllabus("b", 2));
      expect(second.removed).toEqual({ chapters: 1, units: 3, problem_sets: 0, questions: 0 });
      expect(await ids()).toEqual({ chapters: ["ch-b"], units: ["u-b-1", "u-b-2"], problemSets: [], questions: [] });
      expect(second.plan).toEqual(await repo.loadPlanData(OWNER));
      // 같은 ID로 다시 내도 지운 뒤 넣으므로 기본 키 충돌 없이 교체
      await repo.replaceCourseSource(OWNER, course.course_id, syllabus("b", 2));
      expect((await ids()).units).toEqual(["u-b-1", "u-b-2"]);
    });

    it("짭라버스(PSEUDO_SYLLABUS)로 내도 실라버스와 같은 교체 단위다", async () => {
      await repo.replaceCourseSource(OWNER, course.course_id, syllabus("a"));
      const r = await repo.replaceCourseSource(OWNER, course.course_id, syllabus("p", 1, course.course_id, "PSEUDO_SYLLABUS"));
      expect(r.removed).toMatchObject({ chapters: 1, units: 2 });
      expect(await ids()).toMatchObject({ chapters: ["ch-p"], units: ["u-p-1"] });
      await repo.replaceCourseSource(OWNER, course.course_id, syllabus("s"));
      expect((await ids()).chapters).toEqual(["ch-s"]);
    });

    it("문제 목록을 다시 내면 문제 자료만 한 벌로 바뀌고 단원은 그대로다", async () => {
      await repo.replaceCourseSource(OWNER, course.course_id, syllabus("a"));
      await repo.replaceCourseSource(OWNER, course.course_id, problems("a", ["u-a-1"]));
      const r = await repo.replaceCourseSource(OWNER, course.course_id, problems("b", ["u-a-2", "u-a-1"]));
      expect(r.removed).toEqual({ chapters: 0, units: 0, problem_sets: 1, questions: 2 });
      expect(await ids()).toEqual({ chapters: ["ch-a"], units: ["u-a-1", "u-a-2"], problemSets: ["ps-b"], questions: ["q-b-1", "q-b-2"] });
      expect(r.plan.questions.find((q) => q.question_id === "q-b-1")?.unit_ids).toEqual(["u-a-2", "u-a-1"]);
      expect(await db.questionItemUnit.count()).toBe(4);
    });

    it("실라버스 교체 시 문제 목록도 함께 지워지고 removed에 지운 수가 담긴다", async () => {
      await repo.replaceCourseSource(OWNER, course.course_id, syllabus("a"));
      await repo.replaceCourseSource(OWNER, course.course_id, problems("a", ["u-a-1", "u-a-2"]));
      const r = await repo.replaceCourseSource(OWNER, course.course_id, syllabus("b", 1));
      expect(r.removed).toEqual({ chapters: 1, units: 2, problem_sets: 1, questions: 2 });
      expect(await ids()).toEqual({ chapters: ["ch-b"], units: ["u-b-1"], problemSets: [], questions: [] });
      expect(await db.questionItemUnit.count()).toBe(0);
    });

    it("블록만 있는 과목에 다시 내면 409(COURSE_HAS_BLOCKS)이고 단원·블록 수가 그대로다", async () => {
      await repo.savePlanAdditions(OWNER, plan());
      const before = await repo.loadPlanData(OWNER);
      const err = await replaceError(syllabus("b"));
      expect(err.code).toBe("COURSE_HAS_BLOCKS");
      expect(err.counts).toEqual({ sessions: 0, progress_records: 0, tasks: 3 });
      expect((await replaceError(problems("b", ["u1"]))).code).toBe("COURSE_HAS_BLOCKS");
      expect(await repo.loadPlanData(OWNER)).toEqual(before);
    });

    it("블록이 있어도 교체 대상이 없으면(문제 목록 첫 제출) 409 없이 더해진다", async () => {
      await repo.savePlanAdditions(OWNER, scopeWithBlock());
      const r = await repo.replaceCourseSource(OWNER, course.course_id, problems("a", ["u1"]));
      expect(r.removed).toEqual({ chapters: 0, units: 0, problem_sets: 0, questions: 0 });
      expect(await ids()).toMatchObject({ problemSets: ["ps-a"], units: ["u1", "u2"] });
      expect(r.plan.tasks.map((t) => t.task_id)).toEqual(["t-learn"]);
      // 이제 지울 것이 생겼으므로 다시 내면 409
      expect((await replaceError(problems("b", ["u1"]))).code).toBe("COURSE_HAS_BLOCKS");
      expect((await ids()).problemSets).toEqual(["ps-a"]);
    });

    it("실행 기록이 있는 과목에 다시 내면 409(COURSE_HAS_RECORDS) — 기록을 먼저 판정", async () => {
      await repo.savePlanAdditions(OWNER, plan());
      await repo.submitProgress(OWNER, { request_id: "req-src-0001", task_id: "t-recall", session_id: null, progress_percent: 30 });
      const before = await repo.loadPlanData(OWNER);
      const err = await replaceError(syllabus("b"));
      expect(err.code).toBe("COURSE_HAS_RECORDS");
      expect(err.counts).toEqual({ sessions: 0, progress_records: 1, tasks: 3 });
      expect(await repo.loadPlanData(OWNER)).toEqual(before);
    });

    it("교체 중 검증 실패(새 문항이 없는 단원을 가리킴·새 단원이 다른 챕터에 붙음) 시 이전 데이터가 그대로다 (롤백)", async () => {
      await repo.replaceCourseSource(OWNER, course.course_id, syllabus("a"));
      await repo.replaceCourseSource(OWNER, course.course_id, problems("a", ["u-a-1"]));
      const before = await repo.loadPlanData(OWNER);
      await expect(repo.replaceCourseSource(OWNER, course.course_id, problems("b", ["u-없음"]))).rejects.toThrow(PlanValidationError);
      const bad = syllabus("b");
      bad.units[0]!.chapter_id = "ch-a";
      const err = await repo.replaceCourseSource(OWNER, course.course_id, bad).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PlanValidationError);
      expect((err as PlanValidationError).issues.map((i) => i.id)).toContain("u-b-1");
      expect(await repo.loadPlanData(OWNER)).toEqual(before);
    });

    it("다른 과목 소속 챕터·자료를 넣으면 PlanValidationError이고 아무것도 바뀌지 않는다", async () => {
      const other = await repo.createCourse(OWNER, { name: "선형대수", exam_date: "2026-12-18" });
      await repo.replaceCourseSource(OWNER, course.course_id, syllabus("a"));
      const before = await repo.loadPlanData(OWNER);
      const err = await repo.replaceCourseSource(OWNER, course.course_id, syllabus("b", 2, other.course_id)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PlanValidationError);
      expect((err as PlanValidationError).issues).toContainEqual(expect.objectContaining({ code: "CROSS_COURSE_REF", id: "ch-b" }));
      await expect(repo.replaceCourseSource(OWNER, course.course_id, problems("b", ["u-a-1"], other.course_id))).rejects.toThrow(PlanValidationError);
      expect(await repo.loadPlanData(OWNER)).toEqual(before);
    });

    it("다른 사용자의 과목이면 NotFoundError, 아무것도 바뀌지 않음", async () => {
      await repo.replaceCourseSource(OWNER, course.course_id, syllabus("a"));
      const before = await repo.loadPlanData(OWNER);
      await expect(repo.replaceCourseSource(OTHER, course.course_id, syllabus("b"))).rejects.toThrow(NotFoundError);
      await expect(repo.replaceCourseSource(OWNER, "course_없음", syllabus("b"))).rejects.toThrow(NotFoundError);
      expect(await repo.loadPlanData(OWNER)).toEqual(before);
    });

    it("교체해도 다른 과목의 챕터·단원·문항·블록은 그대로다", async () => {
      const other = await repo.createCourse(OWNER, { name: "선형대수", exam_date: "2026-12-18" });
      await repo.replaceCourseSource(OWNER, other.course_id, syllabus("la", 2, other.course_id));
      await repo.replaceCourseSource(OWNER, other.course_id, problems("la", ["u-la-1"], other.course_id));
      await repo.savePlanAdditions(OWNER, {
        tasks: [{ ...task("t-la"), course_id: other.course_id, items: [{ item_id: "i-la", task_id: "t-la", scope_ref: { kind: "QUESTION", id: "q-la-1" }, order: 0 }] }],
        taskMeta: [{ task_id: "t-la", estimated_minutes: 60, instruction_text: "인출" }],
      });
      const otherRows = async () => {
        const p = await repo.loadPlanData(OWNER);
        return {
          chapters: p.chapters.filter((c) => c.course_id === other.course_id),
          units: p.units.filter((u) => u.unit_id.startsWith("u-la")),
          problemSets: p.problemSets.filter((x) => x.course_id === other.course_id),
          questions: p.questions.filter((q) => q.problem_set_id === "ps-la"),
          tasks: p.tasks,
        };
      };
      const before = await otherRows();
      await repo.replaceCourseSource(OWNER, course.course_id, syllabus("a"));
      await repo.replaceCourseSource(OWNER, course.course_id, problems("a", ["u-a-1"]));
      await repo.replaceCourseSource(OWNER, course.course_id, syllabus("b"));
      await repo.replaceCourseSource(OWNER, course.course_id, problems("b", ["u-b-1"]));
      await repo.replaceCourseSource(OWNER, course.course_id, problems("c", ["u-b-2"]));
      expect(await otherRows()).toEqual(before);
      expect(before.questions).toHaveLength(2);
    });

    it("해석 결과가 비면(입력 배열 모두 0개) 기존 단원을 지우지 않는다 (kept_existing)", async () => {
      const fresh = await repo.replaceCourseSource(OWNER, course.course_id, { kind: "SYLLABUS", chapters: [], units: [] });
      expect(fresh.kept_existing).toBe(false);
      await repo.replaceCourseSource(OWNER, course.course_id, syllabus("a"));
      await repo.replaceCourseSource(OWNER, course.course_id, problems("a", ["u-a-1"]));
      const before = await repo.loadPlanData(OWNER);
      const r = await repo.replaceCourseSource(OWNER, course.course_id, { kind: "SYLLABUS", chapters: [], units: [] });
      expect(r).toMatchObject({ kept_existing: true, removed: { chapters: 0, units: 0, problem_sets: 0, questions: 0 } });
      const r2 = await repo.replaceCourseSource(OWNER, course.course_id, { kind: "RECALL_PROBLEM_LIST", problemSets: [], questions: [] });
      expect(r2.kept_existing).toBe(true);
      expect(await repo.loadPlanData(OWNER)).toEqual(before);
    });

    it("챕터만 있고 단원이 0개인 결과·문제 자료만 있고 문항이 0개인 결과는 빈 결과가 아니라 그대로 저장(교체)된다", async () => {
      // 첫 제출: 단원 없는 챕터도 저장 (이전 savePlanAdditions와 같음)
      const first = await repo.replaceCourseSource(OWNER, course.course_id, { kind: "SYLLABUS", chapters: syllabus("x").chapters, units: [] });
      expect(first).toMatchObject({ kept_existing: false, removed: { chapters: 0, units: 0, problem_sets: 0, questions: 0 } });
      expect(await ids()).toMatchObject({ chapters: ["ch-x"], units: [] });

      await repo.replaceCourseSource(OWNER, course.course_id, syllabus("a"));
      await repo.replaceCourseSource(OWNER, course.course_id, problems("a", ["u-a-1"]));
      // 교체 대상이 있을 때: 문제 자료만(문항 0개) → 문제 자료 교체, 단원 그대로
      const ps = await repo.replaceCourseSource(OWNER, course.course_id, { kind: "RECALL_PROBLEM_LIST", problemSets: problems("b", []).problemSets, questions: [] });
      expect(ps).toMatchObject({ kept_existing: false, removed: { chapters: 0, units: 0, problem_sets: 1, questions: 2 } });
      expect(await ids()).toEqual({ chapters: ["ch-a"], units: ["u-a-1", "u-a-2"], problemSets: ["ps-b"], questions: [] });
      // 챕터만(단원 0개) → 챕터·단원·문제 자료 교체
      const ch = await repo.replaceCourseSource(OWNER, course.course_id, { kind: "SYLLABUS", chapters: syllabus("c").chapters, units: [] });
      expect(ch).toMatchObject({ kept_existing: false, removed: { chapters: 1, units: 2, problem_sets: 1, questions: 0 } });
      expect(await ids()).toEqual({ chapters: ["ch-c"], units: [], problemSets: [], questions: [] });
    });

    it("runExclusive 안에서 교체한 뒤 예외가 나면 삭제까지 모두 롤백된다", async () => {
      await repo.replaceCourseSource(OWNER, course.course_id, syllabus("a"));
      await repo.replaceCourseSource(OWNER, course.course_id, problems("a", ["u-a-1"]));
      const before = await repo.loadPlanData(OWNER);
      await expect(
        repo.runExclusive(OWNER, async (r) => {
          const res = await r.replaceCourseSource(OWNER, course.course_id, syllabus("b"));
          expect(res.removed.problem_sets).toBe(1);
          expect((await r.loadPlanData(OWNER)).units.map((u) => u.unit_id)).toEqual(["u-b-1", "u-b-2"]);
          throw new Error("일부러 실패");
        }),
      ).rejects.toThrow("일부러 실패");
      expect(await repo.loadPlanData(OWNER)).toEqual(before);
    });

    it("courseActivity: 다른 사용자 과목은 NotFoundError, 세션·기록·블록 수를 센다", async () => {
      await expect(repo.courseActivity(OTHER, course.course_id)).rejects.toThrow(NotFoundError);
      expect(await repo.courseActivity(OWNER, course.course_id)).toEqual({ sessions: 0, progress_records: 0, tasks: 0 });
      await repo.savePlanAdditions(OWNER, plan());
      await repo.startSession(OWNER, { task_id: "t-learn", at: "2026-12-01T09:00:00Z" });
      await repo.submitProgress(OWNER, { request_id: "req-src-0002", task_id: "t-recall", session_id: null, progress_percent: 0 });
      expect(await repo.courseActivity(OWNER, course.course_id)).toEqual({ sessions: 1, progress_records: 1, tasks: 3 });
    });
  });

  it("가용 구간 하나는 366일까지 — 더 긴 구간은 거절하고 저장하지 않는다 (#233)", async () => {
    const start = "2026-12-01T00:00:00Z";
    const plus = (days: number, ms = 0) => new Date(Date.parse(start) + days * 86_400_000 + ms).toISOString();
    expect(await repo.replaceAvailability(OWNER, [{ start, end: plus(366) }])).toHaveLength(1);
    await expect(repo.replaceAvailability(OWNER, [{ start, end: plus(366, 1) }])).rejects.toThrow(z.ZodError);
    expect((await repo.listAvailability(OWNER))[0]!.end).toBe(plus(366));
  });

  describe("학습범위 이름 바꾸기·지우기 (F02, #229)", () => {
    /** 대단원 2개(ch1: u1·u2, ch2: u3) + 기출 문항 q1(u1만)·q2(u1·u3) — 블록 없음 */
    const scope = (): PlanAdditions => ({
      chapters: [
        { chapter_id: "ch1", course_id: course.course_id, name: "Ch.3 파생상품" },
        { chapter_id: "ch2", course_id: course.course_id, name: "AI 기반 품질관리" },
      ],
      units: [
        { unit_id: "u1", chapter_id: "ch1", name: "바이노미얼 모델", display_order: 1 },
        { unit_id: "u2", chapter_id: "ch1", name: "블랙-숄즈 모형", display_order: 2 },
        { unit_id: "u3", chapter_id: "ch2", name: "AI 기반 품질관리", display_order: 3 },
      ],
      problemSets: [{ problem_set_id: "ps1", course_id: course.course_id, label: "2025년 기출", question_range_raw: "1-2" }],
      questions: [
        { question_id: "q1", problem_set_id: "ps1", label: "1", unit_ids: ["u1"] },
        { question_id: "q2", problem_set_id: "ps1", label: "2", unit_ids: ["u1", "u3"] },
      ],
    });

    it("대단원·중단원 이름을 바꿔도 ID·순서는 그대로다 (§8.3.3)", async () => {
      await repo.savePlanAdditions(OWNER, scope());
      await repo.renameScope(OWNER, course.course_id, { kind: "CHAPTER", id: "ch1", name: "  파생상품 가격결정 " });
      const p = await repo.renameScope(OWNER, course.course_id, { kind: "UNIT", id: "u2", name: "Black-Scholes-Merton" });
      expect(p.chapters.map((c) => [c.chapter_id, c.name])).toEqual([["ch1", "파생상품 가격결정"], ["ch2", "AI 기반 품질관리"]]);
      expect(p.units.map((u) => [u.unit_id, u.name, u.display_order])).toEqual([["u1", "바이노미얼 모델", 1], ["u2", "Black-Scholes-Merton", 2], ["u3", "AI 기반 품질관리", 3]]);
    });

    it("계획이 있는 과목도 이름은 바꿀 수 있다 (ID가 그대로라 과업 참조가 깨지지 않음)", async () => {
      await repo.savePlanAdditions(OWNER, plan());
      const p = await repo.renameScope(OWNER, course.course_id, { kind: "UNIT", id: "u1", name: "이항 모형" });
      expect(p.units.find((u) => u.unit_id === "u1")!.name).toBe("이항 모형");
      expect(p.tasks).toHaveLength(3);
    });

    it("빈 이름·다른 사용자·다른 과목·없는 행은 거부하고 아무것도 바뀌지 않는다", async () => {
      await repo.savePlanAdditions(OWNER, scope());
      const before = await repo.loadPlanData(OWNER);
      const other = await repo.createCourse(OWNER, { name: "선형대수", exam_date: "2026-12-18" });
      await expect(repo.renameScope(OWNER, course.course_id, { kind: "UNIT", id: "u1", name: "   " })).rejects.toThrow();
      await expect(repo.renameScope(OTHER, course.course_id, { kind: "UNIT", id: "u1", name: "x" })).rejects.toThrow(NotFoundError);
      await expect(repo.renameScope(OWNER, other.course_id, { kind: "CHAPTER", id: "ch1", name: "x" })).rejects.toThrow(NotFoundError);
      await expect(repo.deleteScope(OWNER, other.course_id, { kind: "UNIT", id: "u1" })).rejects.toThrow(NotFoundError);
      await expect(repo.deleteScope(OTHER, course.course_id, { kind: "CHAPTER", id: "ch1" })).rejects.toThrow(NotFoundError);
      await expect(repo.deleteScope(OWNER, course.course_id, { kind: "UNIT", id: "u_없음" })).rejects.toThrow(NotFoundError);
      const after = await repo.loadPlanData(OWNER);
      expect({ ...after, courses: before.courses }).toEqual(before);
    });

    it("품질경영 \"AI 기반 품질관리\" 중단원을 지우면 빈 대단원도 사라지고, 그 단원에만 연결된 문항 링크만 빠진다", async () => {
      await repo.savePlanAdditions(OWNER, scope());
      const r = await repo.deleteScope(OWNER, course.course_id, { kind: "UNIT", id: "u3" });
      expect(r.removed).toEqual({ chapters: 1, units: 1, questions: 0, problemSets: 0 });
      expect(r.plan.chapters.map((c) => c.chapter_id)).toEqual(["ch1"]);
      expect(r.plan.units.map((u) => u.unit_id)).toEqual(["u1", "u2"]);
      expect(r.plan.questions.map((q) => [q.question_id, q.unit_ids])).toEqual([["q1", ["u1"]], ["q2", ["u1"]]]);
    });

    it("대단원을 지우면 그 안의 중단원도 지워지고, 지운 단원에만 연결된 문항과 문항이 없어진 문제 자료도 지워진다", async () => {
      await repo.savePlanAdditions(OWNER, scope());
      const r = await repo.deleteScope(OWNER, course.course_id, { kind: "CHAPTER", id: "ch1" });
      expect(r.removed).toEqual({ chapters: 1, units: 2, questions: 1, problemSets: 0 });
      expect(r.plan.units.map((u) => u.unit_id)).toEqual(["u3"]);
      expect(r.plan.questions.map((q) => [q.question_id, q.unit_ids])).toEqual([["q2", ["u3"]]]);
      const r2 = await repo.deleteScope(OWNER, course.course_id, { kind: "CHAPTER", id: "ch2" });
      expect(r2.removed).toEqual({ chapters: 1, units: 1, questions: 1, problemSets: 1 });
      expect(r2.plan.problemSets).toEqual([]);
    });

    it("계획(블록)이 있는 과목은 단원을 지울 수 없다 (409, 구현 가정) — 아무것도 바뀌지 않음", async () => {
      await repo.savePlanAdditions(OWNER, plan());
      const before = await repo.loadPlanData(OWNER);
      const err = await repo.deleteScope(OWNER, course.course_id, { kind: "UNIT", id: "u1" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ScopeNotDeletableError);
      expect(err).toBeInstanceOf(ConflictError);
      expect((err as ScopeNotDeletableError).code).toBe("COURSE_HAS_BLOCKS");
      expect(await repo.loadPlanData(OWNER)).toEqual(before);
    });

    it("실행 기록이 있는 과목은 기록을 먼저 판정해 409(COURSE_HAS_RECORDS) — 아무것도 바뀌지 않음", async () => {
      await repo.savePlanAdditions(OWNER, plan());
      await repo.submitProgress(OWNER, { request_id: "req-scope-0001", task_id: "t-recall", session_id: null, progress_percent: 30 });
      const before = await repo.loadPlanData(OWNER);
      const err = await repo.deleteScope(OWNER, course.course_id, { kind: "CHAPTER", id: "ch1" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ScopeNotDeletableError);
      expect((err as ScopeNotDeletableError).code).toBe("COURSE_HAS_RECORDS");
      expect(await repo.loadPlanData(OWNER)).toEqual(before);
    });
  });

  describe("배정·보류 후보", () => {
    beforeEach(async () => {
      await repo.savePlanAdditions(OWNER, plan());
    });

    it("재계획: 끝난 배정은 남기고 앞으로의 배정·보류 후보만 바꾼다", async () => {
      await repo.replaceSchedule(OWNER, {
        now: "2026-12-01T00:00:00Z",
        blocks: [
          { task_id: "t-learn", start: "2026-12-01T09:00:00Z", end: "2026-12-01T10:00:00Z", split_index: 0 },
          { task_id: "t-recall", start: "2026-12-01T11:00:00Z", end: "2026-12-01T12:00:00Z", split_index: 0 },
        ],
        holds: [{ task_id: "t-review", reason: "NO_CAPACITY" }],
      });
      const from = new Date("2026-12-01T09:00:00Z"), until = new Date("2026-12-01T10:30:00Z");
      expect(await repo.listStudyHistory(OWNER, from, until)).toEqual([{
        course_id: course.course_id, measured: false, start: from.getTime(), end: Date.parse("2026-12-01T10:00:00Z"),
      }]);
      expect(await repo.listStudyHistory("other-owner", from, until)).toEqual([]);
      const [past] = await repo.listScheduleBlocks(OWNER);
      await repo.submitReview(OWNER, { request_id: "past-confirm-zero", items: [{ block_id: past!.block_id, progress_percent: 0 }] }, until.toISOString());
      expect(await repo.listStudyHistory(OWNER, from, until)).toEqual([]);
      const r = await repo.replaceSchedule(OWNER, {
        now: "2026-12-01T10:30:00Z",
        blocks: [{ task_id: "t-recall", start: "2026-12-01T13:00:00Z", end: "2026-12-01T14:00:00Z", split_index: 0 }],
        holds: [],
      });
      expect(r.blocks.map((b) => [b.task_id, b.start])).toEqual([
        ["t-learn", "2026-12-01T09:00:00.000Z"],
        ["t-recall", "2026-12-01T13:00:00.000Z"],
      ]);
      expect(r.holds).toEqual([]);
    });

    it("실행 중인 세션이 붙은 배정은 재계획에서 지우지 않는다", async () => {
      const { blocks } = await repo.replaceSchedule(OWNER, {
        now: "2026-12-01T00:00:00Z",
        blocks: [{ task_id: "t-learn", start: "2026-12-01T09:00:00Z", end: "2026-12-01T10:00:00Z", split_index: 0 }],
        holds: [],
      });
      await repo.startSession(OWNER, { task_id: "t-learn", block_id: blocks[0]!.block_id, at: "2026-12-01T09:05:00Z" });
      const locked = await repo.listLockedBlocks(OWNER, "2026-12-01T09:10:00Z");
      expect(locked.map((b) => b.block_id)).toEqual([blocks[0]!.block_id]);
      const from = new Date("2026-12-01T09:00:00Z"), until = new Date("2026-12-01T09:10:00Z");
      expect(await repo.listStudyHistory(OWNER, from, until)).toEqual([{
        course_id: course.course_id, measured: true, start: Date.parse("2026-12-01T09:05:00Z"), end: until.getTime(),
      }]);
      const r = await repo.replaceSchedule(OWNER, { now: "2026-12-01T09:10:00Z", blocks: [], holds: [] });
      expect(r.blocks.map((b) => b.block_id)).toEqual([blocks[0]!.block_id]);
    });

    it("완료된 과업이 있는 상태에서 재계획: 일찍 끝낸 배정은 지우지 않고 지금까지로 줄여 기록으로 남긴다", async () => {
      const { blocks } = await repo.replaceSchedule(OWNER, {
        now: "2026-12-01T00:00:00Z",
        blocks: [{ task_id: "t-learn", start: "2026-12-01T09:00:00Z", end: "2026-12-01T10:00:00Z", split_index: 0 }],
        holds: [],
      });
      const s = await repo.startSession(OWNER, { task_id: "t-learn", block_id: blocks[0]!.block_id, at: "2026-12-01T09:00:00Z" });
      await repo.applyTimerEvent(OWNER, s.session_id, "PAUSE", "2026-12-01T09:05:00Z");
      await repo.applyTimerEvent(OWNER, s.session_id, "RESUME", "2026-12-01T09:15:00Z");
      await repo.applyTimerEvent(OWNER, s.session_id, "END", "2026-12-01T09:20:00Z");
      await repo.submitProgress(OWNER, { request_id: "zero-with-timer", task_id: "t-learn", session_id: s.session_id, progress_percent: 0 });
      const from = new Date("2026-12-01T09:00:00Z"), until = new Date("2026-12-01T09:21:00Z");
      expect(await repo.listStudyHistory(OWNER, from, until)).toEqual([
        { course_id: course.course_id, measured: true, start: from.getTime(), end: Date.parse("2026-12-01T09:05:00Z") },
        { course_id: course.course_id, measured: true, start: Date.parse("2026-12-01T09:15:00Z"), end: Date.parse("2026-12-01T09:20:00Z") },
      ]);
      const r = await repo.replaceSchedule(OWNER, { now: "2026-12-01T09:21:00Z", blocks: [], holds: [] });
      expect(r.blocks).toEqual([expect.objectContaining({ block_id: blocks[0]!.block_id, end: "2026-12-01T09:21:00.000Z" })]);
      expect((await repo.getSession(OWNER, s.session_id)).block_id).toBe(blocks[0]!.block_id);
    });

    it("가용시간 수동 입력: 시작 < 종료만 허용", async () => {
      const w = await repo.replaceAvailability(OWNER, [{ start: "2026-12-01T19:00:00+09:00", end: "2026-12-01T22:00:00+09:00" }]);
      expect(w[0]).toMatchObject({ start: "2026-12-01T10:00:00.000Z", end: "2026-12-01T13:00:00.000Z" });
      await expect(repo.replaceAvailability(OWNER, [{ start: "2026-12-01T22:00:00+09:00", end: "2026-12-01T19:00:00+09:00" }])).rejects.toThrow();
    });
  });
  describe("하루 정리 (F07·§4.7, #88)", () => {
    const NOW = "2026-12-01T13:00:00.000Z";
    let blk: Record<"a" | "b" | "c" | "f", string>;

    beforeEach(async () => {
      await repo.savePlanAdditions(OWNER, plan());
      const { blocks } = await repo.replaceSchedule(OWNER, {
        now: "2026-12-01T00:00:00Z",
        blocks: [
          { task_id: "t-recall", start: "2026-12-01T09:00:00Z", end: "2026-12-01T10:00:00Z", split_index: 0 },
          { task_id: "t-learn", start: "2026-12-01T10:00:00Z", end: "2026-12-01T11:00:00Z", split_index: 0 },
          { task_id: "t-recall", start: "2026-12-01T11:00:00Z", end: "2026-12-01T12:00:00Z", split_index: 1 },
          { task_id: "t-learn", start: "2026-12-02T09:00:00Z", end: "2026-12-02T10:00:00Z", split_index: 1 },
        ],
        holds: [],
      });
      const at = (start: string) => blocks.find((b) => b.start === start)!.block_id;
      blk = {
        a: at("2026-12-01T09:00:00.000Z"),
        c: at("2026-12-01T10:00:00.000Z"),
        b: at("2026-12-01T11:00:00.000Z"),
        f: at("2026-12-02T09:00:00.000Z"),
      };
    });

    const remaining = async (taskId: string) => (await repo.loadPlanData(OWNER)).tasks.find((t) => t.task_id === taskId)!.remaining_percent;
    const review = (request_id: string, items: { block_id: string; progress_percent: number; note?: string | null }[], owner = OWNER, now = NOW) =>
      repo.submitReview(owner, { request_id, items }, now);
    const rejectCode = async (p: Promise<unknown>) => {
      const e = await p.then(
        () => null,
        (err: unknown) => err,
      );
      expect(e).toBeInstanceOf(ReviewBlockError);
      return { code: (e as ReviewBlockError).code, block: (e as ReviewBlockError).blockId };
    };

    it("세션에 배정이 있으면 수행률 기록에 block_id가 복사되고, 세션 없이 낸 수행률은 block_id null", async () => {
      const s = await repo.startSession(OWNER, { task_id: "t-recall", block_id: blk.a, at: "2026-12-01T09:00:00Z" });
      await repo.applyTimerEvent(OWNER, s.session_id, "END", "2026-12-01T09:40:00Z");
      const viaSession = await repo.submitProgress(OWNER, { request_id: "req-copy-1", task_id: "t-recall", session_id: s.session_id, progress_percent: 70 });
      expect(viaSession.record.block_id).toBe(blk.a);
      const plain = await repo.submitProgress(OWNER, { request_id: "req-copy-2", task_id: "t-learn", progress_percent: 30 });
      expect(plain.record.block_id).toBeNull();
      expect(await repo.listReviewMarks(OWNER)).toEqual([{ block_id: blk.a, progress_percent: 70 }]);
    });

    it("타이머 없이 block_id를 붙여 낸 수행률은 그 배정에 연결되고, 다른 Task·다른 사용자의 배정이면 NotFoundError, 세션 배정과 다르면 ConflictError", async () => {
      const r = await repo.submitProgress(OWNER, { request_id: "req-blk-01", task_id: "t-recall", block_id: blk.a, progress_percent: 40 });
      expect(r.record).toMatchObject({ block_id: blk.a, session_id: null, remaining_before: 100, remaining_after: 60 });
      // block_id를 생략한 재전송도 같은 응답 (duplicate)
      expect((await repo.submitProgress(OWNER, { request_id: "req-blk-01", task_id: "t-recall", progress_percent: 40 })).duplicate).toBe(true);
      // 같은 request_id에 다른 배정이면 내용이 다른 응답
      await expect(repo.submitProgress(OWNER, { request_id: "req-blk-01", task_id: "t-recall", block_id: blk.b, progress_percent: 40 })).rejects.toThrow(ConflictError);

      // t-learn의 배정을 t-recall 수행률에 붙임 → 404
      await expect(repo.submitProgress(OWNER, { request_id: "req-blk-02", task_id: "t-recall", block_id: blk.c, progress_percent: 10 })).rejects.toThrow(NotFoundError);
      await expect(repo.submitProgress(OTHER, { request_id: "req-blk-03", task_id: "t-recall", block_id: blk.a, progress_percent: 10 })).rejects.toThrow(NotFoundError);

      const s = await repo.startSession(OWNER, { task_id: "t-recall", block_id: blk.b, at: "2026-12-01T11:00:00Z" });
      await repo.applyTimerEvent(OWNER, s.session_id, "END", "2026-12-01T11:30:00Z");
      await expect(
        repo.submitProgress(OWNER, { request_id: "req-blk-04", task_id: "t-recall", session_id: s.session_id, block_id: blk.a, progress_percent: 10 }),
      ).rejects.toThrow(ConflictError);
      expect(await remaining("t-recall")).toBe(60);
      expect(await repo.listProgressRecords(OWNER, "t-recall")).toHaveLength(1);
    });

    it("지난 배정을 0%로 정리 → 잔여율 그대로(완료 아님), 기록에 block_id·0%·전후 잔여율 같음", async () => {
      const res = await review("review-zero-01", [{ block_id: blk.a, progress_percent: 0 }]);
      expect(res.duplicate).toBe(false);
      expect(res.items).toEqual([
        {
          block_id: blk.a,
          task_id: "t-recall",
          record: expect.objectContaining({
            request_id: `review-zero-01#${blk.a}`,
            block_id: blk.a,
            session_id: null,
            progress_percent: 0,
            remaining_before: 100,
            remaining_after: 100,
            note: null,
          }),
        },
      ]);
      expect(await remaining("t-recall")).toBe(100);
    });

    it("같은 Task의 지난 배정 두 개를 70%·50%로 한 번에 정리 — 늦은 것부터 보내도 시작 시각 순으로 100→30→15, listProgressRecords도 그 순서", async () => {
      const res = await review("review-order-1", [
        { block_id: blk.b, progress_percent: 50 },
        { block_id: blk.a, progress_percent: 70, note: "5번 마지막 계산 다시" },
      ]);
      // 응답은 요청 순서, 적용은 시작 시각 순
      expect(res.items.map((i) => [i.block_id, i.record.remaining_before, i.record.remaining_after])).toEqual([
        [blk.b, 30, 15],
        [blk.a, 100, 30],
      ]);
      expect(await remaining("t-recall")).toBe(15);
      const t = (await repo.loadPlanData(OWNER)).tasks.find((x) => x.task_id === "t-recall")!;
      expect(t.resume_note).toBe("5번 마지막 계산 다시");
      const records = await repo.listProgressRecords(OWNER, "t-recall");
      expect(records.map((r) => [r.block_id, r.remaining_before, r.remaining_after])).toEqual([
        [blk.a, 100, 30],
        [blk.b, 30, 15],
      ]);
    });

    it("같은 request_id 재전송은 duplicate: true, 기록 수·잔여율 그대로", async () => {
      const items = [
        { block_id: blk.a, progress_percent: 70, note: "메모" },
        { block_id: blk.c, progress_percent: 0 },
      ];
      const first = await review("review-dup-01", items);
      const again = await review("review-dup-01", items);
      expect(again.duplicate).toBe(true);
      expect(again.items.map((i) => i.record.record_id)).toEqual(first.items.map((i) => i.record.record_id));
      // 순서를 바꿔 보내도 같은 내용이면 재전송 (응답은 이번 요청 순서)
      const reordered = await review("review-dup-01", [...items].reverse());
      expect(reordered.duplicate).toBe(true);
      expect(reordered.items.map((i) => i.block_id)).toEqual([blk.c, blk.a]);
      expect(await repo.listProgressRecords(OWNER)).toHaveLength(2);
      expect(await remaining("t-recall")).toBe(30);
      expect(await remaining("t-learn")).toBe(100);
    });

    it("같은 request_id에 다른 내용이면 RequestIdReusedError, 아무것도 바뀌지 않음", async () => {
      await review("review-reuse-1", [{ block_id: blk.a, progress_percent: 70 }]);
      await expect(review("review-reuse-1", [{ block_id: blk.a, progress_percent: 50 }])).rejects.toThrow(RequestIdReusedError);
      await expect(review("review-reuse-1", [{ block_id: blk.a, progress_percent: 70, note: "다른 메모" }])).rejects.toThrow(RequestIdReusedError);
      await expect(
        review("review-reuse-1", [
          { block_id: blk.a, progress_percent: 70 },
          { block_id: blk.c, progress_percent: 0 },
        ]),
      ).rejects.toThrow(RequestIdReusedError);
      expect(await repo.listProgressRecords(OWNER)).toHaveLength(1);
      expect(await remaining("t-recall")).toBe(30);
      expect(await remaining("t-learn")).toBe(100);
    });

    it("아직 끝나지 않은 배정이 섞이면 BLOCK_NOT_PAST이고 다른 항목도 기록되지 않음 (전체 롤백)", async () => {
      expect(
        await rejectCode(
          review("review-past-01", [
            { block_id: blk.a, progress_percent: 70 },
            { block_id: blk.f, progress_percent: 0 },
          ]),
        ),
      ).toEqual({ code: "BLOCK_NOT_PAST", block: blk.f });
      // 진행 중 구간(시작했지만 끝나지 않음)도 정리 대상 아님
      expect(await rejectCode(review("review-past-02", [{ block_id: blk.a, progress_percent: 0 }], OWNER, "2026-12-01T09:30:00Z"))).toEqual({
        code: "BLOCK_NOT_PAST",
        block: blk.a,
      });
      expect(await repo.listProgressRecords(OWNER)).toHaveLength(0);
      expect(await remaining("t-recall")).toBe(100);
    });

    it("이미 기록이 연결된 배정은 BLOCK_ALREADY_REVIEWED (다른 request_id로 다시 보내도 이중 적용 없음)", async () => {
      await review("review-twice-1", [{ block_id: blk.a, progress_percent: 70 }]);
      expect(await rejectCode(review("review-twice-2", [{ block_id: blk.a, progress_percent: 70 }]))).toEqual({ code: "BLOCK_ALREADY_REVIEWED", block: blk.a });
      // 타이머 없이 block_id를 붙여 낸 수행률도 그 배정의 기록
      await repo.submitProgress(OWNER, { request_id: "req-blk-twice", task_id: "t-learn", block_id: blk.c, progress_percent: 0 });
      expect(await rejectCode(review("review-twice-3", [{ block_id: blk.c, progress_percent: 50 }]))).toEqual({ code: "BLOCK_ALREADY_REVIEWED", block: blk.c });
      expect(await remaining("t-recall")).toBe(30);
      expect(await remaining("t-learn")).toBe(100);
    });

    it("잔여율 0인 Task의 배정은 TASK_COMPLETED (같은 요청의 앞 항목으로 완료된 경우 포함)", async () => {
      expect(
        await rejectCode(
          review("review-done-01", [
            { block_id: blk.a, progress_percent: 100 },
            { block_id: blk.b, progress_percent: 0 },
          ]),
        ),
      ).toEqual({ code: "TASK_COMPLETED", block: blk.b });
      expect(await remaining("t-recall")).toBe(100);
      await repo.submitProgress(OWNER, { request_id: "req-done-0001", task_id: "t-recall", progress_percent: 100 });
      expect(await rejectCode(review("review-done-02", [{ block_id: blk.a, progress_percent: 0 }]))).toEqual({ code: "TASK_COMPLETED", block: blk.a });
    });

    it("실행 중 세션이 붙은 지난 배정은 SESSION_ACTIVE", async () => {
      await repo.startSession(OWNER, { task_id: "t-learn", block_id: blk.c, at: "2026-12-01T10:00:00Z" });
      expect(await rejectCode(review("review-sess-01", [{ block_id: blk.c, progress_percent: 0 }]))).toEqual({ code: "SESSION_ACTIVE", block: blk.c });
      expect(await repo.listProgressRecords(OWNER)).toHaveLength(0);
    });

    it("수행률 없이 끝난 세션이 있는 배정을 정리하면 그 세션(가장 늦게 끝난 것)에 연결되고, 그 세션으로 다시 수행률을 내면 409", async () => {
      const s1 = await repo.startSession(OWNER, { task_id: "t-learn", block_id: blk.c, at: "2026-12-01T10:00:00Z" });
      await repo.applyTimerEvent(OWNER, s1.session_id, "END", "2026-12-01T10:10:00Z");
      const s2 = await repo.startSession(OWNER, { task_id: "t-learn", block_id: blk.c, at: "2026-12-01T10:20:00Z" });
      await repo.applyTimerEvent(OWNER, s2.session_id, "END", "2026-12-01T10:50:00Z");
      const res = await review("review-ended-1", [{ block_id: blk.c, progress_percent: 60 }]);
      expect(res.items[0]!.record).toMatchObject({ session_id: s2.session_id, block_id: blk.c, remaining_after: 40 });
      await expect(
        repo.submitProgress(OWNER, { request_id: "req-ended-again", task_id: "t-learn", session_id: s2.session_id, progress_percent: 10 }),
      ).rejects.toThrow("이 세션에는 이미 수행률이 기록됐습니다");
      expect(await remaining("t-learn")).toBe(40);
    });

    it("다른 사용자의 배정은 NotFoundError, 다른 사용자가 같은 request_id를 써도 각자 적용", async () => {
      await expect(review("review-users-1", [{ block_id: blk.a, progress_percent: 0 }], OTHER)).rejects.toThrow(NotFoundError);
      await expect(review("review-users-1", [{ block_id: "blk_missing", progress_percent: 0 }])).rejects.toThrow(NotFoundError);

      const oc = await repo.createCourse(OTHER, { name: "선형대수", exam_date: "2026-12-12" });
      await repo.savePlanAdditions(OTHER, {
        chapters: [{ chapter_id: "och", course_id: oc.course_id, name: "Ch.1" }],
        units: [{ unit_id: "ou1", chapter_id: "och", name: "행렬", display_order: 1 }],
        tasks: [{ ...task("o-learn"), course_id: oc.course_id, items: [{ item_id: "i-o", task_id: "o-learn", scope_ref: { kind: "UNIT", id: "ou1" }, order: 0 }] }],
        taskMeta: [{ task_id: "o-learn", estimated_minutes: 60, instruction_text: "x" }],
      });
      const { blocks } = await repo.replaceSchedule(OTHER, {
        now: "2026-12-01T00:00:00Z",
        blocks: [{ task_id: "o-learn", start: "2026-12-01T09:00:00Z", end: "2026-12-01T10:00:00Z", split_index: 0 }],
        holds: [],
      });
      const mine = await review("review-users-1", [{ block_id: blk.a, progress_percent: 70 }]);
      const theirs = await review("review-users-1", [{ block_id: blocks[0]!.block_id, progress_percent: 20 }], OTHER);
      expect(mine.duplicate).toBe(false);
      expect(theirs.duplicate).toBe(false);
      expect(await repo.listProgressRecords(OTHER)).toHaveLength(1);
      expect(await repo.listProgressRecords(OWNER)).toHaveLength(1);
    });

    it("listReviewMarks는 소유자 범위이고 block_id 있는 기록만 돌려준다", async () => {
      await review("review-marks-1", [
        { block_id: blk.a, progress_percent: 0 },
        { block_id: blk.c, progress_percent: 30 },
      ]);
      await repo.submitProgress(OWNER, { request_id: "req-marks-plain", task_id: "t-review", progress_percent: 10 });
      const marks = await repo.listReviewMarks(OWNER);
      expect(marks).toHaveLength(2);
      expect(marks).toEqual(
        expect.arrayContaining([
          { block_id: blk.a, progress_percent: 0 },
          { block_id: blk.c, progress_percent: 30 },
        ]),
      );
      expect(await repo.listReviewMarks(OTHER)).toEqual([]);
    });

    it("ReviewInput: 빈 items·50개 초과·block_id 중복·다른 키·범위 밖 수행률·짧은 request_id는 거부", async () => {
      await expect(review("review-bad-01", [])).rejects.toThrow();
      await expect(review("review-bad-02", Array.from({ length: 51 }, (_, i) => ({ block_id: `b${i}`, progress_percent: 0 })))).rejects.toThrow();
      await expect(
        review("review-bad-03", [
          { block_id: blk.a, progress_percent: 0 },
          { block_id: blk.a, progress_percent: 10 },
        ]),
      ).rejects.toThrow();
      await expect(repo.submitReview(OWNER, { request_id: "review-bad-04", items: [{ block_id: blk.a, progress_percent: 0, extra: 1 }] } as never, NOW)).rejects.toThrow();
      await expect(review("review-bad-05", [{ block_id: blk.a, progress_percent: 101 }])).rejects.toThrow();
      await expect(review("review-bad-06", [{ block_id: blk.a, progress_percent: 10.5 }])).rejects.toThrow();
      await expect(review("short", [{ block_id: blk.a, progress_percent: 0 }])).rejects.toThrow();
      expect(await repo.listProgressRecords(OWNER)).toHaveLength(0);
    });
  });

  describe("요일별 가용시간 패턴 (#92 · 설계 정리 D1)", () => {
    it("패턴을 통째로 교체하고 요일·시작 순으로 돌려준다, 다른 사용자와 섞이지 않고 데모 초기화로 지워진다", async () => {
      await repo.ensureUser(OTHER, "다른 사용자");
      await repo.replaceWeeklyAvailability(OTHER, [{ weekday: 3, start_minute: 600, end_minute: 660 }]);
      await repo.replaceWeeklyAvailability(OWNER, [{ weekday: 0, start_minute: 0, end_minute: 60 }]);
      const saved = await repo.replaceWeeklyAvailability(OWNER, [
        { weekday: 1, start_minute: 1140, end_minute: 1320 },
        { weekday: 0, start_minute: 1380, end_minute: 1440 },
        { weekday: 1, start_minute: 420, end_minute: 480 },
      ]);
      const expected = [
        { weekday: 0, start_minute: 1380, end_minute: 1440 },
        { weekday: 1, start_minute: 420, end_minute: 480 },
        { weekday: 1, start_minute: 1140, end_minute: 1320 },
      ];
      expect(saved).toEqual(expected);
      expect(await repo.listWeeklyAvailability(OWNER)).toEqual(expected);
      expect(await repo.listWeeklyAvailability(OTHER)).toEqual([{ weekday: 3, start_minute: 600, end_minute: 660 }]);
      await repo.resetUserData(OWNER);
      expect(await repo.listWeeklyAvailability(OWNER)).toEqual([]);
    });

    it("요일·분 범위 밖이거나 시작 ≥ 종료면 저장하지 않는다", async () => {
      await expect(repo.replaceWeeklyAvailability(OWNER, [{ weekday: 7, start_minute: 0, end_minute: 60 }])).rejects.toThrow();
      await expect(repo.replaceWeeklyAvailability(OWNER, [{ weekday: 1, start_minute: 600, end_minute: 600 }])).rejects.toThrow();
      await expect(repo.replaceWeeklyAvailability(OWNER, [{ weekday: 1, start_minute: 0, end_minute: 1441 }])).rejects.toThrow();
    });
  });

  describe("재계획 이력 (#238)", () => {
    beforeEach(async () => {
      await repo.savePlanAdditions(OWNER, plan());
    });
    const summary = {
      blocks: [{ task_id: "t-learn", start: "2026-12-01T09:00:00+09:00", end: "2026-12-01T10:00:00+09:00" }],
      holds: [{ task_id: "t-review", reason: "NO_CAPACITY" as const }],
      core_conflict: { task_ids: ["t-learn", "t-recall"] as [string, string], chosen_task_id: null },
    };

    it("재계획 한 번마다 한 행: 시각·트리거·배정/보류/충돌 요약을 UTC로 저장하고 기록한 순서로 돌려준다", async () => {
      const second = await repo.recordReplanEvent(OWNER, { at: "2026-12-01T01:00:00Z", trigger: "PROGRESS", summary: { blocks: [], holds: [], core_conflict: null } });
      const first = await repo.recordReplanEvent(OWNER, { at: "2026-12-01T00:00:00Z", trigger: "INITIAL_PLAN", summary });
      expect(first.event_id).toMatch(/^replan_/);
      // 기준 시각(at)이 아니라 기록한 순서 (같은 사용자의 재계획은 소유자 잠금으로 직렬화)
      expect(await repo.listReplanEvents(OWNER)).toEqual([
        second,
        {
          event_id: first.event_id,
          at: "2026-12-01T00:00:00.000Z",
          trigger: "INITIAL_PLAN",
          summary: { ...summary, blocks: [{ task_id: "t-learn", start: "2026-12-01T00:00:00.000Z", end: "2026-12-01T01:00:00.000Z" }] },
        },
      ]);
      expect(await repo.listReplanEvents(OTHER)).toEqual([]);
    });

    it("알 수 없는 트리거·형식이 틀린 요약·없는 과업은 저장하지 않는다", async () => {
      await expect(repo.recordReplanEvent(OWNER, { at: "2026-12-01T00:00:00Z", trigger: "SOMETHING" as never, summary })).rejects.toThrow();
      await expect(
        repo.recordReplanEvent(OWNER, { at: "2026-12-01T00:00:00Z", trigger: "MANUAL", summary: { ...summary, holds: [{ task_id: "t-review", reason: "LATER" as never }] } }),
      ).rejects.toThrow();
      await expect(
        repo.recordReplanEvent(OWNER, { at: "2026-12-01T00:00:00Z", trigger: "MANUAL", summary: { ...summary, blocks: [{ task_id: "없음", start: "2026-12-01T00:00:00Z", end: "2026-12-01T01:00:00Z" }] } }),
      ).rejects.toThrow(NotFoundError);
      expect(await db.replanEvent.count()).toBe(0);
    });

    it("잠금 트랜잭션이 실패하면 이력도 남지 않는다 (replaceSchedule과 함께 롤백)", async () => {
      await expect(
        repo.runExclusive(OWNER, async (r) => {
          await r.replaceSchedule(OWNER, { now: "2026-12-01T00:00:00Z", blocks: [{ task_id: "t-learn", start: "2026-12-01T09:00:00Z", end: "2026-12-01T10:00:00Z", split_index: 0 }], holds: [] });
          await r.recordReplanEvent(OWNER, { at: "2026-12-01T00:00:00Z", trigger: "MANUAL", summary });
          throw new Error("뒤 단계 실패");
        }),
      ).rejects.toThrow("뒤 단계 실패");
      expect(await repo.listReplanEvents(OWNER)).toEqual([]);
      expect(await repo.listScheduleBlocks(OWNER)).toEqual([]);
    });

    it("과업이 지워져도 이력은 남고, 데모 초기화(resetUserData)는 그 사용자의 이력만 지운다", async () => {
      await repo.recordReplanEvent(OWNER, { at: "2026-12-01T00:00:00Z", trigger: "MANUAL", summary });
      const otherCourse = await repo.createCourse(OTHER, { name: "선형대수", exam_date: "2026-12-12" });
      await repo.replaceCourseSource(OTHER, otherCourse.course_id, {
        kind: "SYLLABUS",
        chapters: [{ chapter_id: "o-ch", course_id: otherCourse.course_id, name: "Ch.1" }],
        units: [{ unit_id: "o-u1", chapter_id: "o-ch", name: "행렬", display_order: 1 }],
      });
      await repo.savePlanAdditions(OTHER, {
        tasks: [{ ...task("o-t1"), course_id: otherCourse.course_id, items: [{ item_id: "i-o-t1", task_id: "o-t1", scope_ref: { kind: "UNIT", id: "o-u1" }, order: 0 }] }],
        taskMeta: [{ task_id: "o-t1", estimated_minutes: 60, instruction_text: "읽기" }],
      });
      await repo.recordReplanEvent(OTHER, { at: "2026-12-01T00:00:00Z", trigger: "MANUAL", summary: { blocks: [], holds: [{ task_id: "o-t1", reason: "NO_CAPACITY" }], core_conflict: null } });
      await db.task.deleteMany({ where: { task_id: "t-review" } });
      expect(await repo.listReplanEvents(OWNER)).toHaveLength(1);
      await repo.resetUserData(OWNER);
      expect(await repo.listReplanEvents(OWNER)).toEqual([]);
      expect(await repo.listReplanEvents(OTHER)).toHaveLength(1);
    });
  });

  describe("실제 완료 시각 (F07·F09, #96 · 설계 정리 D2)", () => {
    // 기록 created_at은 DB 시계(실제 현재 시각)라, 배정 종료를 쓰는 경우는 그보다 이른 날짜의 배정으로 확인한다
    const NOW = "2026-11-01T13:00:00.000Z";
    beforeEach(async () => {
      await repo.savePlanAdditions(OWNER, plan());
    });
    const submit = (request_id: string, task_id: string, progress_percent: number) =>
      repo.submitProgress(OWNER, { request_id, task_id, progress_percent });

    it("세션·배정 없이 100% 응답 → 그 기록의 생성 시각이 완료 시각 (RECORDED)", async () => {
      const res = await submit("req-done-01", "t-learn", 100);
      expect(await repo.listTaskCompletions(OWNER)).toEqual([
        { task_id: "t-learn", record_id: res.record.record_id, completed_at: res.record.created_at, source: "RECORDED" },
      ]);
    });

    it("타이머 세션을 끝내고 100% 응답 → 세션 종료 시각이 완료 시각 (SESSION_END, 응답 시각과 다름)", async () => {
      const s = await repo.startSession(OWNER, { task_id: "t-learn", at: "2026-11-01T10:00:00Z" });
      await repo.applyTimerEvent(OWNER, s.session_id, "END", "2026-11-01T10:50:00Z");
      const res = await repo.submitProgress(OWNER, { request_id: "req-sess-01", task_id: "t-learn", session_id: s.session_id, progress_percent: 100 });
      expect(await repo.listTaskCompletions(OWNER)).toEqual([
        { task_id: "t-learn", record_id: res.record.record_id, completed_at: "2026-11-01T10:50:00.000Z", source: "SESSION_END" },
      ]);
    });

    it("처음 블록을 70% 수행하고 종료 → 완료 시각 없음", async () => {
      await submit("req-part-01", "t-learn", 70);
      expect(await repo.listTaskCompletions(OWNER)).toEqual([]);
    });

    it("잔여 30%인 블록을 이어서 100% 수행 → 잔여율을 0으로 만든 두 번째 기록의 시각", async () => {
      const first = await submit("req-cont-01", "t-learn", 70);
      const second = await submit("req-cont-02", "t-learn", 100);
      const [c] = await repo.listTaskCompletions(OWNER);
      expect(c).toEqual({ task_id: "t-learn", record_id: second.record.record_id, completed_at: second.record.created_at, source: "RECORDED" });
      expect(c!.record_id).not.toBe(first.record.record_id);
    });

    it("0% 수행 응답은 완료 시각을 만들지 않는다", async () => {
      await submit("req-zero-01", "t-learn", 0);
      expect(await repo.listTaskCompletions(OWNER)).toEqual([]);
    });

    it("타이머 종료 ≠ 100% 완료 — 수행률 없이 세션만 끝내면 완료 시각 없음", async () => {
      const s = await repo.startSession(OWNER, { task_id: "t-learn", at: "2026-12-01T10:00:00Z" });
      await repo.applyTimerEvent(OWNER, s.session_id, "END", "2026-12-01T10:50:00Z");
      expect(await repo.listTaskCompletions(OWNER)).toEqual([]);
    });

    it("같은 응답 재전송·이후 재계획 저장 뒤 다시 조회해도 원래 완료 시각이 보존된다", async () => {
      const res = await submit("req-keep-01", "t-learn", 100);
      const before = await repo.listTaskCompletions(OWNER);
      expect((await submit("req-keep-01", "t-learn", 100)).duplicate).toBe(true);
      await repo.replaceSchedule(OWNER, {
        now: "2026-12-05T00:00:00Z",
        blocks: [{ task_id: "t-recall", start: "2026-12-05T09:00:00Z", end: "2026-12-05T10:00:00Z", split_index: 0 }],
        holds: [],
      });
      const after = await repo.listTaskCompletions(OWNER);
      expect(after).toEqual(before);
      expect(after[0]!.completed_at).toBe(res.record.created_at);
    });

    it("하루 정리로 지난 배정을 나중에 100% 응답 → 완료 시각은 그 배정의 종료 시각 (BLOCK_END, 응답 시각·엔진 now와 다름)", async () => {
      const { blocks } = await repo.replaceSchedule(OWNER, {
        now: "2026-11-01T00:00:00Z",
        blocks: [{ task_id: "t-learn", start: "2026-11-01T10:00:00Z", end: "2026-11-01T11:00:00Z", split_index: 0 }],
        holds: [],
      });
      const res = await repo.submitReview(OWNER, { request_id: "review-done-01", items: [{ block_id: blocks[0]!.block_id, progress_percent: 100 }] }, NOW);
      const record = res.items[0]!.record;
      const [c] = await repo.listTaskCompletions(OWNER);
      expect(c).toEqual({ task_id: "t-learn", record_id: record.record_id, completed_at: blocks[0]!.end, source: "BLOCK_END" });
      expect(c!.completed_at).not.toBe(record.created_at);
      expect(c!.completed_at).not.toBe(NOW);
    });

    it("앞으로의 배정을 미리 100% 응답 → 배정 종료가 아니라 응답 시각 (완료 시각이 미래가 되지 않음)", async () => {
      const { blocks } = await repo.replaceSchedule(OWNER, {
        now: "2026-11-01T00:00:00Z",
        blocks: [{ task_id: "t-learn", start: "2099-01-01T10:00:00Z", end: "2099-01-01T11:00:00Z", split_index: 0 }],
        holds: [],
      });
      const res = await repo.submitProgress(OWNER, { request_id: "req-early-01", task_id: "t-learn", block_id: blocks[0]!.block_id, progress_percent: 100 });
      const [c] = await repo.listTaskCompletions(OWNER);
      expect(c).toEqual({ task_id: "t-learn", record_id: res.record.record_id, completed_at: res.record.created_at, source: "BLOCK_END" });
    });

    it("하루 정리 한 번에 같은 Task를 50%→100%로 정리 → 0에 도달한 기록 하나만 완료", async () => {
      const { blocks } = await repo.replaceSchedule(OWNER, {
        now: "2026-11-01T00:00:00Z",
        blocks: [
          { task_id: "t-learn", start: "2026-11-01T09:00:00Z", end: "2026-11-01T10:00:00Z", split_index: 0 },
          { task_id: "t-learn", start: "2026-11-01T10:00:00Z", end: "2026-11-01T11:00:00Z", split_index: 1 },
        ],
        holds: [],
      });
      const [b0, b1] = [...blocks].sort((a, b) => a.start.localeCompare(b.start));
      const res = await repo.submitReview(
        OWNER,
        { request_id: "review-two-01", items: [{ block_id: b0!.block_id, progress_percent: 50 }, { block_id: b1!.block_id, progress_percent: 100 }] },
        NOW,
      );
      const zero = res.items.find((i) => i.record.remaining_after === 0)!.record;
      expect(zero.block_id).toBe(b1!.block_id);
      expect(await repo.listTaskCompletions(OWNER)).toEqual([{ task_id: "t-learn", record_id: zero.record_id, completed_at: b1!.end, source: "BLOCK_END" }]);
    });

    it("다른 사용자의 완료 기록은 섞이지 않는다", async () => {
      const oc = await repo.createCourse(OTHER, { name: "선형대수", exam_date: "2026-12-12" });
      await repo.savePlanAdditions(OTHER, {
        chapters: [{ chapter_id: "och", course_id: oc.course_id, name: "Ch.1" }],
        units: [{ unit_id: "ou1", chapter_id: "och", name: "행렬", display_order: 1 }],
        tasks: [{ ...task("o-learn"), course_id: oc.course_id, items: [{ item_id: "i-o", task_id: "o-learn", scope_ref: { kind: "UNIT", id: "ou1" }, order: 0 }] }],
        taskMeta: [{ task_id: "o-learn", estimated_minutes: 60, instruction_text: "x" }],
      });
      await repo.submitProgress(OTHER, { request_id: "req-other-01", task_id: "o-learn", progress_percent: 100 });
      expect(await repo.listTaskCompletions(OWNER)).toEqual([]);
      expect((await repo.listTaskCompletions(OTHER)).map((c) => c.task_id)).toEqual(["o-learn"]);
    });
  });
});
