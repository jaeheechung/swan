/** 에이전트 호출 상한·호출 로그 (#85). 기록은 테스트 DB(agent_call)에 남김 */
import { AgentInputError, AgentOutputError, AgentTimeoutError, AgentUnavailableError, createMockAgent, type SwanAgent, withValidation } from "@swan/agent";
import type { Course } from "@swan/contracts";
import { createPrismaClient, createRepository } from "@swan/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { AgentRateLimitError, errorCode, guardAgent, limitFromEnv, llmStepsFor } from "./agent-guard";
import { toErrorResponse } from "./http";
import { submitExternalSource } from "./planning";

const testDbUrl = process.env["TEST_DATABASE_URL"];
const OWNER = "owner-agent-guard";
const OTHER = "owner-agent-guard-2";
const SECRET_TEXT = "학생이 붙여넣은 원문 — 로그에 남으면 안 됨";
const USAGE = { model: "gemini-3.5-flash-lite", input_tokens: 1200, output_tokens: 300, total_tokens: 1500 };
const GEMINI_STEPS = llmStepsFor({ LLM_PROVIDER: "gemini" });

describe("에이전트 호출 보호 — DB 없이 확인하는 규칙 (#85)", () => {
  it("실제 LLM 단계는 Gemini의 자료 해석뿐 — 최초 과업(규칙 기반)과 mock은 세지 않음", () => {
    expect(GEMINI_STEPS).toEqual(["parseSyllabus", "readSyllabus", "parseProblemList"]);
    expect(llmStepsFor({ LLM_PROVIDER: "mock" })).toEqual([]);
    expect(llmStepsFor({})).toEqual([]);
  });

  it("AGENT_CALL_LIMIT_PER_HOUR로 상한을 바꾸고 0이면 끔, 잘못된 값이면 기본 30", () => {
    expect(limitFromEnv({})).toBe(30);
    expect(limitFromEnv({ AGENT_CALL_LIMIT_PER_HOUR: "5" })).toBe(5);
    expect(limitFromEnv({ AGENT_CALL_LIMIT_PER_HOUR: "0" })).toBe(0);
    expect(limitFromEnv({ AGENT_CALL_LIMIT_PER_HOUR: "-3" })).toBe(30);
  });

  it("에러 종류는 constructor.name이 아니라 instanceof·명시적 code·name으로 정함 (minify돼도 같은 값)", () => {
    // minify된 빌드처럼 클래스 이름이 의미 없는 경우: name을 따로 정하지 않았으면 상속된 "Error"
    class Xq extends Error {}
    expect(errorCode(new Xq("x"))).toBe("Error");
    expect(errorCode(new AgentUnavailableError("x", 503))).toBe("AGENT_UNAVAILABLE");
    expect(errorCode(new AgentTimeoutError("x", 30_000))).toBe("AGENT_TIMEOUT");
    expect(errorCode(new AgentInputError("x"))).toBe("AGENT_INPUT");
    expect(errorCode(new AgentOutputError("parseSyllabus", []))).toBe("AGENT_OUTPUT");
    expect(errorCode(new TypeError("x"))).toBe("TypeError");
    expect(errorCode(Object.assign(new Error("x"), { code: "P2002" }))).toBe("P2002");
    // 메시지가 섞일 수 있는 code·name은 버림
    expect(errorCode(Object.assign(new Error("x"), { code: `원문 ${SECRET_TEXT}`, name: "bad name!" }))).toBe("UNKNOWN");
    expect(errorCode("문자열")).toBe("UNKNOWN");
  });
});

describe.skipIf(!testDbUrl)("에이전트 호출 상한·로그 (#85)", () => {
  const db = createPrismaClient(testDbUrl);
  const repo = createRepository(db);
  let course: Course;
  let lines: string[];
  let clock: Date;
  const opts = (perHour = 2) => ({ perHour, llmSteps: GEMINI_STEPS, now: () => clock, log: (l: string) => lines.push(l) });
  /** parseSyllabus 호출 수를 세는 mock (검증 래퍼 포함). 성공은 모델을 부른 것처럼 usage를 실음 */
  const counting = (fail?: Error) => {
    const mock = createMockAgent();
    const state = { calls: 0 };
    const agent: SwanAgent = withValidation({
      ...mock,
      parseSyllabus: async (...args) => {
        state.calls++;
        if (fail) throw fail;
        return { ...(await mock.parseSyllabus(...args)), usage: USAGE };
      },
    });
    return { agent, state };
  };
  const ctx = () => ({ courses: [course], chapters: [], units: [], problemSets: [], questions: [] });
  const parse = (a: SwanAgent, text = SECRET_TEXT) => a.parseSyllabus(course, "SYLLABUS", text, ctx());
  const rows = () => db.agentCall.findMany({ where: { user_id: OWNER }, orderBy: { started_at: "asc" } });

  afterAll(() => db.$disconnect());
  beforeEach(async () => {
    await db.agentCall.deleteMany({ where: { user_id: { in: [OWNER, OTHER] } } });
    await repo.ensureUser(OWNER, "상한 테스트");
    await repo.ensureUser(OTHER, "다른 사용자");
    await repo.resetUserData(OWNER);
    course = await repo.createCourse(OWNER, { name: "인공지능", exam_date: "2026-12-18" });
    lines = [];
    clock = new Date("2026-12-01T09:00:00Z");
  });

  it("호출마다 로그 한 줄(단계·소요 시간·성공 여부·토큰 수)을 남기고 원문은 남기지 않으며, DB에 기록한다", async () => {
    const { agent } = counting();
    await parse(guardAgent(agent, repo, OWNER, opts()));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({ event: "agent_call", step: "parseSyllabus", user_id: OWNER, duration_ms: 0, ok: true, error: null, usage: USAGE, counted: true });
    expect(lines[0]).not.toContain(SECRET_TEXT);
    expect(await rows()).toEqual([
      expect.objectContaining({ step: "parseSyllabus", ok: true, error_code: null, duration_ms: 0, counted: true, model: USAGE.model, total_tokens: 1500 }),
    ]);
  });

  it("실패한 호출도 에러 종류와 함께 기록하고 에러는 그대로 던진다 (원문 메시지는 남기지 않음)", async () => {
    const { agent } = counting(new Error(`Gemini 호출 실패(HTTP 400): ${SECRET_TEXT}`));
    await expect(parse(guardAgent(agent, repo, OWNER, opts()))).rejects.toThrow("Gemini 호출 실패");
    expect(JSON.parse(lines[0]!)).toMatchObject({ ok: false, error: "Error", counted: true });
    expect(lines[0]).not.toContain(SECRET_TEXT);
    expect(await db.agentCall.count({ where: { user_id: OWNER, ok: false, error_code: "Error", counted: true } })).toBe(1);
  });

  it("상한 초과 시 에이전트를 부르지 않고 429 RATE_LIMITED, 가장 오래된 호출이 1시간을 넘으면 다시 부를 수 있다", async () => {
    const { agent, state } = counting(new Error("실패도 비용이므로 셈"));
    const guarded = guardAgent(agent, repo, OWNER, opts(2));
    await expect(parse(guarded)).rejects.toThrow();
    clock = new Date(clock.getTime() + 600_000); // 10분 뒤 두 번째
    await expect(parse(guarded)).rejects.toThrow();
    const err = await parse(guarded).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentRateLimitError);
    expect(state.calls).toBe(2);

    const res = toErrorResponse(err);
    expect(res.status).toBe(429);
    // 첫 호출(09:00)이 창을 벗어나는 10:00까지 50분
    expect(res.headers.get("retry-after")).toBe("3000");
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("RATE_LIMITED");
    expect(await db.agentCall.count({ where: { user_id: OWNER } })).toBe(2);

    clock = new Date("2026-12-01T10:00:00.001Z");
    await expect(parse(guarded)).rejects.toThrow("실패도 비용이므로 셈");
    expect(state.calls).toBe(3);
  });

  it("같은 사용자 요청 10개가 동시에 와도 상한(3)만큼만 LLM을 부르고 나머지는 429", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const mock = createMockAgent();
    let calls = 0;
    const slow: SwanAgent = {
      ...mock,
      parseSyllabus: async (...args) => {
        calls++;
        await gate; // 모든 요청이 예약을 마칠 때까지 LLM 호출이 끝나지 않음 (기록이 끝난 뒤에 쓰였다면 모두 통과했을 상황)
        return { ...(await mock.parseSyllabus(...args)), usage: USAGE };
      },
    };
    const guarded = guardAgent(slow, repo, OWNER, opts(3));
    const all = Promise.allSettled(Array.from({ length: 10 }, () => parse(guarded)));
    await expect.poll(() => calls).toBe(3);
    expect(await db.agentCall.count({ where: { user_id: OWNER, ok: null } })).toBe(3);
    release();
    const results = await all;
    expect(calls).toBe(3);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(rejected).toHaveLength(7);
    for (const r of rejected) expect(r.reason).toBeInstanceOf(AgentRateLimitError);
    expect(await db.agentCall.count({ where: { user_id: OWNER, ok: true } })).toBe(3);
  });

  it("LLM 호출 중 함수가 강제 종료돼(결과를 못 씀) 끝나지 않은 호출도 진행 중 행으로 남아 상한에 센다", async () => {
    const mock = createMockAgent();
    let started = 0;
    // maxDuration에 걸려 죽은 요청 흉내: 응답이 영영 오지 않아 finally가 돌지 않음
    const hung: SwanAgent = { ...mock, parseSyllabus: () => (started++, new Promise<never>(() => {})) };
    void parse(guardAgent(hung, repo, OWNER, opts(1)));
    await expect.poll(() => started).toBe(1);

    expect(await rows()).toEqual([expect.objectContaining({ step: "parseSyllabus", ok: null, duration_ms: null, counted: true })]);
    const { agent, state } = counting();
    await expect(parse(guardAgent(agent, repo, OWNER, opts(1)))).rejects.toBeInstanceOf(AgentRateLimitError);
    expect(state.calls).toBe(0);
  });

  it("결과 기록이 실패해도 요청 결과는 그대로 돌려주고, 그 호출은 진행 중으로 남아 상한에 센다", async () => {
    const { agent } = counting();
    const broken = { ...repo, finishAgentCall: async () => Promise.reject(new Error("DB 끊김")) };
    await expect(parse(guardAgent(agent, broken, OWNER, opts(1)))).resolves.toMatchObject({ units: expect.any(Array) });
    expect(await rows()).toEqual([expect.objectContaining({ ok: null, counted: true })]);
    await expect(parse(guardAgent(agent, repo, OWNER, opts(1)))).rejects.toBeInstanceOf(AgentRateLimitError);
  });

  it("입력 거부(AGENT_INPUT)는 상한에 세지 않고, 다른 사용자의 호출은 섞이지 않는다", async () => {
    const { agent } = counting(new AgentInputError("입력이 너무 깁니다"));
    const guarded = guardAgent(agent, repo, OWNER, opts(1));
    await expect(parse(guarded)).rejects.toBeInstanceOf(AgentInputError);
    await expect(parse(guarded)).rejects.toBeInstanceOf(AgentInputError);
    expect(JSON.parse(lines[0]!)).toMatchObject({ ok: false, error: "AGENT_INPUT", counted: false });

    const ok = counting();
    await parse(guardAgent(ok.agent, repo, OWNER, opts(1)));
    await expect(parse(guardAgent(ok.agent, repo, OWNER, opts(1)))).rejects.toBeInstanceOf(AgentRateLimitError);
    // 다른 사용자는 아직 0회
    await expect(guardAgent(ok.agent, repo, OTHER, opts(1)).parseSyllabus(course, "SYLLABUS", "x", ctx())).resolves.toBeDefined();
  });

  it("모델을 부르지 않은 호출은 세지 않음 — 규칙 기반 최초 과업·mock 모드는 DB 기록 없이 로그만, usage 없는 성공은 상한에서 뺌", async () => {
    const mock = createMockAgent();
    // 최초 과업(buildInitialTasks)은 LLM 단계가 아님
    const guarded = guardAgent(mock, repo, OWNER, opts(1));
    await guarded.buildInitialTasks(ctx());
    await guarded.buildInitialTasks(ctx());
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      expect.objectContaining({ step: "buildInitialTasks", ok: true, counted: false }),
      expect.objectContaining({ step: "buildInitialTasks", ok: true, counted: false }),
    ]);
    // mock 모드(LLM 단계 없음)는 자료 해석도 세지 않음
    const mockMode = guardAgent(mock, repo, OWNER, { ...opts(1), llmSteps: llmStepsFor({ LLM_PROVIDER: "mock" }) });
    await parse(mockMode);
    await parse(mockMode);
    expect(await db.agentCall.count({ where: { user_id: OWNER } })).toBe(0);

    // Gemini여도 모델 없이 끝난 성공(예: 학습범위가 없어 parseProblemList가 바로 반환)은 기록은 남기되 세지 않음
    await guarded.parseProblemList(course, "1~5번", ctx());
    await guarded.parseProblemList(course, "1~5번", ctx());
    expect(await db.agentCall.count({ where: { user_id: OWNER, counted: false } })).toBe(2);
    await guarded.assertAvailable("parseSyllabus");
  });

  it("assertAvailable: 상한이면 원문 저장 같은 앞 작업 전에 429, LLM 단계가 아니면 통과", async () => {
    const { agent } = counting();
    const guarded = guardAgent(agent, repo, OWNER, opts(1));
    await guarded.assertAvailable("parseSyllabus");
    await parse(guarded);
    await expect(guarded.assertAvailable("readSyllabus")).rejects.toBeInstanceOf(AgentRateLimitError);
    await guarded.assertAvailable("buildInitialTasks");
    // 대기 시간은 언제나 1시간이 아니라, 가장 오래된 호출이 1시간을 벗어날 때까지 (#234)
    const [first] = await db.agentCall.findMany({ where: { user_id: OWNER }, orderBy: { started_at: "asc" } });
    const later = guardAgent(agent, repo, OWNER, { ...opts(1), now: () => new Date(first!.started_at.getTime() + 50 * 60_000) });
    const err = await later.assertAvailable("parseSyllabus").catch((e: unknown) => e);
    expect((err as AgentRateLimitError).retryAfterSeconds).toBe(600);
    // 0이면 상한을 끔 (기록은 남김)
    const off = guardAgent(agent, repo, OWNER, opts(0));
    await off.assertAvailable("parseSyllabus");
    await parse(off);
    expect(await db.agentCall.count({ where: { user_id: OWNER } })).toBe(2);
  });

  it("자료 제출이 상한에 걸리면 원문을 저장하지 않고 429 — 재시도마다 원문이 쌓이지 않음", async () => {
    const { agent } = counting();
    const guarded = guardAgent(agent, repo, OWNER, opts(1));
    await submitExternalSource(repo, guarded, OWNER, { course_id: course.course_id, kind: "SYLLABUS", text: "Ch.1 탐색" });
    const sources = () => db.externalSource.count({ where: { course_id: course.course_id } });
    expect(await sources()).toBe(1);
    for (let i = 0; i < 3; i++) {
      await expect(submitExternalSource(repo, guarded, OWNER, { course_id: course.course_id, kind: "SYLLABUS", text: SECRET_TEXT })).rejects.toBeInstanceOf(AgentRateLimitError);
    }
    expect(await sources()).toBe(1);
  });

  it("토큰 사용량을 로그·DB에 남긴다 — 성공은 결과의 usage, 출력이 틀려 거부된 호출은 AgentOutputError.usage (#202)", async () => {
    const mock = createMockAgent();
    const ok: SwanAgent = { ...mock, parseSyllabus: async (...args) => ({ ...(await mock.parseSyllabus(...args)), usage: USAGE }) };
    await parse(guardAgent(ok, repo, OWNER, opts()));
    clock = new Date(clock.getTime() + 1000);
    const bad: SwanAgent = { ...mock, parseSyllabus: async () => Promise.reject(new AgentOutputError("parseSyllabus", [{ code: "SCHEMA", message: "x" }], USAGE)) };
    await expect(parse(guardAgent(bad, repo, OWNER, opts()))).rejects.toBeInstanceOf(AgentOutputError);

    expect(lines.map((l) => JSON.parse(l))).toEqual([
      expect.objectContaining({ ok: true, error: null, usage: USAGE }),
      expect.objectContaining({ ok: false, error: "AGENT_OUTPUT", usage: USAGE, counted: true }),
    ]);
    expect((await rows()).map((r) => [r.ok, r.model, r.input_tokens, r.output_tokens, r.total_tokens])).toEqual([
      [true, USAGE.model, 1200, 300, 1500],
      [false, USAGE.model, 1200, 300, 1500],
    ]);
  });

  it("연결 실패·시간 초과는 에러 종류로 기록하고 상한에 세며, 502·504로 응답한다 (#202)", async () => {
    const mock = createMockAgent();
    const failing = (e: Error): SwanAgent => ({ ...mock, parseSyllabus: async () => Promise.reject(e) });
    const down = await parse(guardAgent(failing(new AgentUnavailableError("Gemini 503", 503)), repo, OWNER, opts(2))).catch((e: unknown) => e);
    const slow = await parse(guardAgent(failing(new AgentTimeoutError("시간 초과", 30_000)), repo, OWNER, opts(2))).catch((e: unknown) => e);
    expect(lines.map((l) => JSON.parse(l).error)).toEqual(["AGENT_UNAVAILABLE", "AGENT_TIMEOUT"]);
    await expect(parse(guardAgent(mock, repo, OWNER, opts(2)))).rejects.toBeInstanceOf(AgentRateLimitError);

    const r502 = toErrorResponse(down);
    expect(r502.status).toBe(502);
    expect(await r502.json()).toEqual({ error: { code: "AGENT_UNAVAILABLE", message: expect.stringContaining("다시 시도") } });
    const r504 = toErrorResponse(slow);
    expect(r504.status).toBe(504);
    expect(((await r504.json()) as { error: { code: string } }).error.code).toBe("AGENT_TIMEOUT");
  });
});
