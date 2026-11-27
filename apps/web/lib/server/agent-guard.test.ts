/** 에이전트 호출 상한·호출 로그 (#85). 기록은 테스트 DB(agent_call)에 남김 */
import { AgentInputError, createMockAgent, type SwanAgent, withValidation } from "@swan/agent";
import type { Course } from "@swan/contracts";
import { createPrismaClient, createRepository } from "@swan/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { AgentRateLimitError, guardAgent } from "./agent-guard";
import { toErrorResponse } from "./http";

const testDbUrl = process.env["TEST_DATABASE_URL"];
const OWNER = "owner-agent-guard";
const OTHER = "owner-agent-guard-2";
const SECRET_TEXT = "학생이 붙여넣은 원문 — 로그에 남으면 안 됨";

describe.skipIf(!testDbUrl)("에이전트 호출 상한·로그 (#85)", () => {
  const db = createPrismaClient(testDbUrl);
  const repo = createRepository(db);
  let course: Course;
  let lines: string[];
  let clock: Date;
  const opts = (perHour = 2) => ({ perHour, now: () => clock, log: (l: string) => lines.push(l) });
  /** parseSyllabus 호출 수를 세는 mock (검증 래퍼 포함) */
  const counting = (fail?: Error) => {
    const mock = createMockAgent();
    const state = { calls: 0 };
    const agent: SwanAgent = withValidation({
      ...mock,
      parseSyllabus: async (...args) => {
        state.calls++;
        if (fail) throw fail;
        return mock.parseSyllabus(...args);
      },
    });
    return { agent, state };
  };
  const parse = (a: SwanAgent, text = SECRET_TEXT) => a.parseSyllabus(course, "SYLLABUS", text, { courses: [course], chapters: [], units: [], problemSets: [], questions: [] });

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

  it("호출마다 로그 한 줄(단계·소요 시간·성공 여부)을 남기고 원문은 남기지 않으며, DB에 기록한다", async () => {
    const { agent } = counting();
    await parse(guardAgent(agent, repo, OWNER, opts()));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({ event: "agent_call", step: "parseSyllabus", user_id: OWNER, duration_ms: 0, ok: true, error: null });
    expect(lines[0]).not.toContain(SECRET_TEXT);
    const rows = await db.agentCall.findMany({ where: { user_id: OWNER } });
    expect(rows).toEqual([expect.objectContaining({ step: "parseSyllabus", ok: true, error_code: null, duration_ms: 0 })]);
  });

  it("실패한 호출도 에러 종류와 함께 기록하고 에러는 그대로 던진다 (원문 메시지는 남기지 않음)", async () => {
    const { agent } = counting(new Error(`Gemini 호출 실패(HTTP 503): ${SECRET_TEXT}`));
    await expect(parse(guardAgent(agent, repo, OWNER, opts()))).rejects.toThrow("Gemini 호출 실패");
    expect(JSON.parse(lines[0]!)).toMatchObject({ ok: false, error: "Error" });
    expect(lines[0]).not.toContain(SECRET_TEXT);
    expect(await db.agentCall.count({ where: { user_id: OWNER, ok: false, error_code: "Error" } })).toBe(1);
  });

  it("상한 초과 시 에이전트를 부르지 않고 429 RATE_LIMITED, 1시간이 지나면 다시 부를 수 있다", async () => {
    const { agent, state } = counting(new Error("실패도 비용이므로 셈"));
    const guarded = guardAgent(agent, repo, OWNER, opts(2));
    await expect(parse(guarded)).rejects.toThrow();
    await expect(parse(guarded)).rejects.toThrow();
    const err = await parse(guarded).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentRateLimitError);
    expect(state.calls).toBe(2);

    const res = toErrorResponse(err);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("3600");
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("RATE_LIMITED");

    clock = new Date(clock.getTime() + 3_600_001);
    await expect(parse(guarded)).rejects.toThrow("실패도 비용이므로 셈");
    expect(state.calls).toBe(3);
  });

  it("입력 거부(AGENT_INPUT)는 상한에 세지 않고, 다른 사용자의 호출은 섞이지 않는다", async () => {
    const { agent } = counting(new AgentInputError("입력이 너무 깁니다"));
    const guarded = guardAgent(agent, repo, OWNER, opts(1));
    await expect(parse(guarded)).rejects.toBeInstanceOf(AgentInputError);
    await expect(parse(guarded)).rejects.toBeInstanceOf(AgentInputError);
    expect(JSON.parse(lines[0]!)).toMatchObject({ ok: false, error: "AGENT_INPUT" });

    const ok = counting();
    await parse(guardAgent(ok.agent, repo, OWNER, opts(1)));
    await expect(parse(guardAgent(ok.agent, repo, OWNER, opts(1)))).rejects.toBeInstanceOf(AgentRateLimitError);
    // 다른 사용자는 아직 0회
    await expect(guardAgent(ok.agent, repo, OTHER, opts(1)).parseSyllabus(course, "SYLLABUS", "x", { courses: [course], chapters: [], units: [], problemSets: [], questions: [] })).resolves.toBeDefined();
  });

  it("기록 저장이 실패해도 요청 결과는 그대로 돌려준다", async () => {
    const { agent } = counting();
    const broken = { countAgentCalls: async () => 0, recordAgentCall: async () => Promise.reject(new Error("DB 끊김")) };
    await expect(parse(guardAgent(agent, broken, OWNER, opts()))).resolves.toMatchObject({ units: expect.any(Array) });
  });
});
