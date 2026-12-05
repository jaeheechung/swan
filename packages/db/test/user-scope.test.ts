/**
 * 사용자 구분 (#87) — 사용자 A의 데이터가 사용자 B에게 보이지도, 수정되지도 않는다 (저장소 테스트).
 * ID를 받는 모든 조회·쓰기를 B로 불러 404(NotFoundError)이거나 빈 결과이고, 그 뒤 A의 데이터가 그대로인지 확인합니다.
 */
import type { Course, Task } from "@swan/contracts";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createRepository, NotFoundError, RequestIdReusedError } from "../src/repository";
import { createTestDb, testDbUrl, truncateAll } from "./helpers";

const A = "scope-user-a";
const B = "scope-user-b";
const at = (m: number) => new Date(Date.UTC(2026, 11, 1, 10, m)).toISOString();

describe.skipIf(!testDbUrl)("사용자 구분 (#87, 테스트 DB)", () => {
  const db = createTestDb();
  const repo = createRepository(db);
  let course: Course;
  let blockId: string;
  let sessionId: string;
  let unavailableId: string;

  afterAll(() => db.$disconnect());

  const task = (id: string, courseId: string, unitId: string): Task => ({
    task_id: id,
    series_id: `s-${id}`,
    course_id: courseId,
    activity: "LEARN",
    round_no: 1,
    tier: "CORE",
    required_unit_ids: [],
    review_anchor_task_id: null,
    remaining_percent: 100,
    resume_note: null,
    items: [{ item_id: `i-${id}`, task_id: id, scope_ref: { kind: "UNIT", id: unitId }, order: 0 }],
  });

  beforeEach(async () => {
    await truncateAll(db);
    await repo.ensureUser(A, "A");
    await repo.ensureUser(B, "B");
    course = await repo.createCourse(A, { name: "금융공학", exam_date: "2026-12-10", priority_level: "HIGH" });
    await repo.replaceCourseSource(A, course.course_id, {
      kind: "SYLLABUS",
      chapters: [{ chapter_id: "a-ch", course_id: course.course_id, name: "Ch.1" }],
      units: [{ unit_id: "a-u1", chapter_id: "a-ch", name: "바이노미얼 모델", display_order: 1 }],
      workloads: [{ unit_id: "a-u1", weeks: 2 }],
    });
    await repo.savePlanAdditions(A, {
      tasks: [task("a-t1", course.course_id, "a-u1"), task("a-t2", course.course_id, "a-u1")],
      taskMeta: ["a-t1", "a-t2"].map((task_id) => ({ task_id, estimated_minutes: 60, instruction_text: "읽기" })),
    });
    const { blocks } = await repo.replaceSchedule(A, {
      now: at(0),
      blocks: [{ task_id: "a-t1", start: at(10), end: at(70), split_index: 0 }],
      holds: [{ task_id: "a-t2", reason: "NO_CAPACITY" }],
    });
    blockId = blocks[0]!.block_id;
    const s = await repo.startSession(A, { task_id: "a-t1", block_id: blockId, at: at(10) });
    sessionId = s.session_id;
    await repo.applyTimerEvent(A, sessionId, "END", at(40));
    await repo.submitProgress(A, { request_id: "a-req-0001", task_id: "a-t1", session_id: sessionId, progress_percent: 50, note: "A의 메모" });
    await repo.replaceAvailability(A, [{ start: at(0), end: at(120) }]);
    await repo.replaceCalendarBusy(A, [{ start: at(80), end: at(90) }]);
    await repo.replaceWeeklyAvailability(A, [{ weekday: 1, start_minute: 600, end_minute: 720 }]);
    unavailableId = (await repo.createManualUnavailable(A, { start: at(100), end: at(110) })).unavailable_id;
    await repo.saveCoreConflictChoice(A, ["a-t1", "a-t2"], "a-t1", at(0));
    await repo.recordReplanEvent(A, {
      at: at(0),
      trigger: "MANUAL",
      summary: { blocks: [{ task_id: "a-t1", start: at(10), end: at(70) }], holds: [{ task_id: "a-t2", reason: "NO_CAPACITY" }], core_conflict: null },
    });
    const call = await repo.reserveAgentCall(A, { step: "interpret", started_at: at(0), since: at(-60), limit: 5 });
    if (!call.reserved) throw new Error("예약 실패");
  });

  it("B의 목록 조회에는 A의 과목·계획·배정·세션·기록·시간 조건이 하나도 보이지 않는다", async () => {
    expect(await repo.listCourses(B)).toEqual([]);
    expect(await repo.loadPlanData(B)).toEqual({ courses: [], chapters: [], units: [], problemSets: [], questions: [], tasks: [] });
    expect(await repo.listUnitWorkloads(B)).toEqual([]);
    expect(await repo.listTaskMeta(B)).toEqual([]);
    expect(await repo.listScheduleBlocks(B)).toEqual([]);
    expect(await repo.listLockedBlocks(B, at(0))).toEqual([]);
    expect(await repo.listHoldCandidates(B)).toEqual([]);
    expect(await repo.listActiveSessions(B)).toEqual([]);
    expect(await repo.listStudyHistory(B, new Date(at(-60)), new Date(at(200)))).toEqual([]);
    expect(await repo.sessionTotals(B)).toEqual({});
    expect(await repo.listProgressRecords(B)).toEqual([]);
    expect(await repo.listProgressRecords(B, "a-t1")).toEqual([]);
    expect(await repo.listReviewMarks(B)).toEqual([]);
    expect(await repo.listStudySpeedSamples(B)).toEqual([]);
    expect(await repo.listTaskCompletions(B)).toEqual([]);
    expect(await repo.listAvailability(B)).toEqual([]);
    expect(await repo.listCalendarBusy(B)).toEqual([]);
    expect(await repo.listWeeklyAvailability(B)).toEqual([]);
    expect(await repo.listManualUnavailable(B)).toEqual([]);
    expect(await repo.getCoreConflict(B)).toBeNull();
    expect(await repo.getCoreConflictChoice(B, ["a-t1", "a-t2"])).toBeNull();
    expect(await repo.countAgentCalls(B, new Date(at(-60)))).toBe(0);
    expect(await repo.listReplanEvents(B)).toEqual([]);
    expect(await repo.courseHasTasks(B, course.course_id)).toBe(false);
    expect(await repo.getActiveSession(B, "a-t1")).toBeNull();
  });

  it("B가 A의 과목·블록·세션·배정·불가 구간 ID로 조회하면 404", async () => {
    await expect(repo.getCourse(B, course.course_id)).rejects.toThrow(NotFoundError);
    await expect(repo.courseActivity(B, course.course_id)).rejects.toThrow(NotFoundError);
    await expect(repo.getSession(B, sessionId)).rejects.toThrow(NotFoundError);
  });

  it("B가 A의 ID로 수정·삭제·기록하면 404이고 A의 데이터는 그대로다", async () => {
    const before = {
      plan: await repo.loadPlanData(A),
      blocks: await repo.listScheduleBlocks(A),
      records: await repo.listProgressRecords(A),
      session: await repo.getSession(A, sessionId),
      unavailable: await repo.listManualUnavailable(A),
    };
    const nf = (p: Promise<unknown>) => expect(p).rejects.toThrow(NotFoundError);

    // 과목 (F01·F02·F03)
    await nf(repo.updateCourse(B, course.course_id, { name: "B가 바꿈" }));
    await nf(repo.deleteCourse(B, course.course_id));
    await nf(repo.saveExternalSource(B, course.course_id, "SYLLABUS", "B의 텍스트"));
    await nf(repo.saveSyllabusUpload(B, course.course_id, { files: [], text: "B" }));
    await nf(repo.replaceCourseSource(B, course.course_id, { kind: "SYLLABUS", chapters: [], units: [] }));
    // 블록·메모 (F07)
    await nf(repo.updateResumeNote(B, "a-t1", "B의 메모"));
    await nf(repo.submitProgress(B, { request_id: "b-req-0001", task_id: "a-t1", progress_percent: 10 }));
    await nf(repo.submitProgress(B, { request_id: "b-req-0002", task_id: "a-t2", progress_percent: 10 }));
    // 세션·타이머 (F06)
    await nf(repo.startSession(B, { task_id: "a-t2", at: at(50) }));
    await nf(repo.applyTimerEvent(B, sessionId, "PAUSE", at(50)));
    // 배정·하루 정리
    await nf(repo.replaceSchedule(B, { now: at(0), blocks: [{ task_id: "a-t2", start: at(10), end: at(70), split_index: 0 }], holds: [] }));
    // 재계획 이력 (#238): A의 과업 ID로 B의 이력을 남기지 못함
    await nf(repo.recordReplanEvent(B, { at: at(0), trigger: "MANUAL", summary: { blocks: [{ task_id: "a-t1", start: at(10), end: at(70) }], holds: [], core_conflict: null } }));
    await nf(repo.recordReplanEvent(B, { at: at(0), trigger: "MANUAL", summary: { blocks: [], holds: [], core_conflict: { task_ids: ["a-t1", "a-t2"], chosen_task_id: null } } }));
    await nf(repo.submitReview(B, { request_id: "b-review-1", items: [{ block_id: blockId, progress_percent: 0 }] }, at(200)));
    // 날짜별 불가 구간
    await nf(repo.updateManualUnavailable(B, unavailableId, { start: at(0), end: at(5) }));
    await nf(repo.deleteManualUnavailable(B, unavailableId));

    // B의 쓰기(목록 교체·초기화)는 B 자신의 데이터만 바꿈
    await repo.replaceAvailability(B, []);
    await repo.replaceCalendarBusy(B, []);
    await repo.replaceWeeklyAvailability(B, []);
    await repo.replaceCoreConflict(B, null);
    await repo.resetUserData(B);

    expect(await repo.loadPlanData(A)).toEqual(before.plan);
    expect(await repo.listScheduleBlocks(A)).toEqual(before.blocks);
    expect(await repo.listProgressRecords(A)).toEqual(before.records);
    expect(await repo.getSession(A, sessionId)).toEqual(before.session);
    expect(await repo.listManualUnavailable(A)).toEqual(before.unavailable);
    expect(await repo.listAvailability(A)).toHaveLength(1);
    expect(await repo.listCalendarBusy(A)).toHaveLength(1);
    expect(await repo.listWeeklyAvailability(A)).toHaveLength(1);
    expect(await repo.listUnitWorkloads(A)).toEqual([{ unit_id: "a-u1", weeks: 2 }]);
    expect(await repo.listHoldCandidates(A)).toHaveLength(1);
    expect(await repo.getCoreConflictChoice(A, ["a-t1", "a-t2"])).not.toBeNull();
    expect(await repo.countAgentCalls(A, new Date(at(-60)))).toBe(1);
    expect(await repo.listReplanEvents(A)).toHaveLength(1);
    expect(await db.replanEvent.count({ where: { user_id: B } })).toBe(0);
  });

  it("B의 에이전트 호출 결과 기록은 A의 호출 행을 바꾸지 않는다", async () => {
    const row = await db.agentCall.findFirstOrThrow({ where: { user_id: A } });
    await repo.finishAgentCall(B, row.call_id, { duration_ms: 1, ok: false, error_code: "B", counted: false, usage: null });
    expect(await db.agentCall.findUniqueOrThrow({ where: { call_id: row.call_id } })).toMatchObject({ ok: null, counted: true });
  });

  it("B가 A가 쓴 request_id로 수행률을 내도 A의 기록 내용을 드러내지 않고 새 ID를 요구한다 (request_id 소유자 범위)", async () => {
    const bc = await repo.createCourse(B, { name: "선형대수", exam_date: "2026-12-12" });
    await repo.replaceCourseSource(B, bc.course_id, {
      kind: "SYLLABUS",
      chapters: [{ chapter_id: "b-ch", course_id: bc.course_id, name: "Ch.1" }],
      units: [{ unit_id: "b-u1", chapter_id: "b-ch", name: "행렬", display_order: 1 }],
    });
    await repo.savePlanAdditions(B, {
      tasks: [task("b-t1", bc.course_id, "b-u1")],
      taskMeta: [{ task_id: "b-t1", estimated_minutes: 60, instruction_text: "읽기" }],
    });
    // 다른 블록이든(이전: "다른 블록에 이미 쓰였습니다") 같은 내용이든, A의 기록을 재전송으로 돌려주지 않음
    await expect(repo.submitProgress(B, { request_id: "a-req-0001", task_id: "b-t1", progress_percent: 50 })).rejects.toThrow(RequestIdReusedError);
    // A의 블록 ID로 같은 내용을 보내면 소유 확인에서 404 (A의 기록·블록 존재를 드러내지 않음)
    await expect(
      repo.submitProgress(B, { request_id: "a-req-0001", task_id: "a-t1", session_id: sessionId, progress_percent: 50, note: "A의 메모" }),
    ).rejects.toThrow(NotFoundError);
    expect(await repo.listProgressRecords(B)).toEqual([]);
    expect((await repo.loadPlanData(B)).tasks[0]?.remaining_percent).toBe(100);
    // A는 같은 ID 재전송이 그대로 duplicate
    const again = await repo.submitProgress(A, { request_id: "a-req-0001", task_id: "a-t1", session_id: sessionId, progress_percent: 50, note: "A의 메모" });
    expect(again.duplicate).toBe(true);
  });
});
