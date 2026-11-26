/**
 * 저장소 계층 테스트 — 테스트용 DB(TEST_DATABASE_URL) 사용. 명세 §10.2 사례를 이름에 그대로 씁니다.
 */
import { applyProgress, type Course, type Task } from "@swan/contracts";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { Prisma } from "../src/generated/prisma/client";
import { ConflictError, CourseNotDeletableError, createRepository, NotFoundError, PlanValidationError, type PlanAdditions } from "../src/repository";
import { CourseUpdate } from "../src/types";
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

    it("CourseUpdate: 빈 객체·알 수 없는 키(course_id)·null·형식 아닌 시험일·빈 이름·잘못된 중요도는 거부", async () => {
      expect(CourseUpdate.safeParse({ name: "x" }).data).toEqual({ name: "x" });
      for (const bad of [{}, { course_id: "c" }, { name: "x", owner_id: OTHER }, { name: null }, { exam_date: "2026/12/02" }, { name: "  " }, { priority_level: "URGENT" }]) {
        expect(CourseUpdate.safeParse(bad).success).toBe(false);
      }
      await expect(repo.updateCourse(OWNER, course.course_id, {} as CourseUpdate)).rejects.toThrow();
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
      await repo.applyTimerEvent(OWNER, s.session_id, "END", "2026-12-01T09:20:00Z");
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
});
