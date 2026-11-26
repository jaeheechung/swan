import { Course } from "@swan/contracts";
import { describe, expect, it, vi } from "vitest";
import { createGeminiAgent, createGeminiClient, GEMINI_DEFAULT_MODEL, GEMINI_LIMITS } from "./gemini";
import { AgentInputError, AgentOutputError, createSwanAgent, type PlanContext, withValidation } from "./index";

const ai = Course.parse({ course_id: "c-ai", name: "인공지능", exam_date: "2026-12-10" });
const empty = (): PlanContext => ({ courses: [ai], chapters: [], units: [], problemSets: [], questions: [] });

/** Gemini generateContent 응답 모양의 가짜 fetch. 실제 API를 부르지 않는다. */
function fakeFetch(...bodies: (unknown | { status: number; body?: unknown })[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  let i = 0;
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init! });
    const next = bodies[Math.min(i++, bodies.length - 1)] as { status?: number; body?: unknown };
    if (next && typeof next.status === "number") return new Response(JSON.stringify(next.body ?? {}), { status: next.status });
    return new Response(JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(next) }] } }] }), { status: 200 });
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

let seq = 0;
const ids = (prefix: string) => `${prefix}_${++seq}`;
const agentWith = (...bodies: unknown[]) => {
  const f = fakeFetch(...bodies);
  return { agent: withValidation(createGeminiAgent({ client: createGeminiClient({ apiKey: "test-key", fetch: f.fetch }), newId: ids })), ...f };
};

describe("Gemini 클라이언트 (#164)", () => {
  it("정한 모델과 키 헤더로 부르고, 응답 형식을 JSON 스키마로 지정한다", async () => {
    const { agent, calls } = agentWith({ chapters: [{ name: "탐색", units: [{ name: "비정보 탐색" }] }], warnings: [] });
    await agent.parseSyllabus(ai, "SYLLABUS", "1장 탐색 - 비정보 탐색", empty());
    expect(calls[0]!.url).toContain(`/models/${GEMINI_DEFAULT_MODEL}:generateContent`);
    expect(GEMINI_DEFAULT_MODEL).toBe("gemini-3.5-flash-lite");
    expect((calls[0]!.init.headers as Record<string, string>)["x-goog-api-key"]).toBe("test-key");
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body.generationConfig.responseMimeType).toBe("application/json");
    expect(body.generationConfig.responseJsonSchema.properties).toHaveProperty("chapters");
    expect(body.generationConfig.responseJsonSchema).not.toHaveProperty("$schema");
  });

  it("키가 없으면 만들 때 바로 알린다", () => {
    expect(() => createGeminiClient({ apiKey: "" })).toThrow("GEMINI_API_KEY");
  });

  it("429·5xx는 한 번만 다시 시도하고, 그래도 실패하면 상태를 알린다 (키는 메시지에 넣지 않음)", async () => {
    const retried = agentWith({ status: 503 }, { chapters: [{ name: "탐색", units: [{ name: "A" }] }], warnings: [] });
    await expect(retried.agent.parseSyllabus(ai, "SYLLABUS", "x", empty())).resolves.toBeTruthy();
    expect(retried.calls).toHaveLength(2);
    const failed = agentWith({ status: 429 }, { status: 429, body: { error: { status: "RESOURCE_EXHAUSTED", message: "quota" } } });
    const err = (await failed.agent.parseSyllabus(ai, "SYLLABUS", "x", empty()).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain("HTTP 429 RESOURCE_EXHAUSTED");
    expect(err.message).not.toContain("test-key");
    expect(failed.calls).toHaveLength(1 + GEMINI_LIMITS.retries);
    const badKey = agentWith({ status: 400, body: { error: { status: "INVALID_ARGUMENT", message: "API key not valid" } } });
    await expect(badKey.agent.parseSyllabus(ai, "SYLLABUS", "x", empty())).rejects.toThrow("HTTP 400");
    expect(badKey.calls).toHaveLength(1);
  });

  it("형식이 틀린 모델 응답은 저장하지 않고 출력 오류로 알린다", async () => {
    const { agent } = agentWith({ chapters: "아님", warnings: [] });
    await expect(agent.parseSyllabus(ai, "SYLLABUS", "x", empty())).rejects.toBeInstanceOf(AgentOutputError);
  });

  it("너무 긴 텍스트는 부르기 전에 거부한다", async () => {
    const { agent, calls } = agentWith({ chapters: [], warnings: [] });
    await expect(agent.parseSyllabus(ai, "SYLLABUS", "가".repeat(GEMINI_LIMITS.maxInputChars + 1), empty())).rejects.toBeInstanceOf(AgentInputError);
    expect(calls).toHaveLength(0);
  });
});

describe("Gemini 실라버스·문제 목록 해석 (F02·F03)", () => {
  it("실라버스: ID와 순서는 코드가 만들고, 같은 과목의 기존 단원 뒤에 이어 붙인다", async () => {
    const { agent } = agentWith({
      chapters: [
        { name: "1장 탐색", units: [{ name: "비정보 탐색" }, { name: "휴리스틱 탐색" }] },
        { name: "빈 장", units: [] },
        { name: "2장 논리", units: [{ name: "명제 논리" }] },
      ],
      warnings: ["시험범위 표시가 없습니다"],
    });
    const ctx = empty();
    ctx.chapters.push({ chapter_id: "old-ch", course_id: ai.course_id, name: "기존" });
    ctx.units.push({ unit_id: "old-u", chapter_id: "old-ch", name: "기존 단원", display_order: 7 });
    const r = await agent.parseSyllabus(ai, "PSEUDO_SYLLABUS", "텍스트", ctx);
    expect(r.chapters.map((c) => c.name)).toEqual(["1장 탐색", "2장 논리"]);
    expect(r.units.map((u) => [u.name, u.display_order])).toEqual([["비정보 탐색", 8], ["휴리스틱 탐색", 9], ["명제 논리", 10]]);
    expect(r.chapters.every((c) => c.course_id === ai.course_id)).toBe(true);
    expect(r.warnings).toEqual(expect.arrayContaining([
      "시험범위 표시가 없습니다", expect.stringContaining("중단원이 없는 대단원"), expect.stringContaining("가상 실라버스"),
    ]));
  });

  it("문제 목록: 단원 참조(U1…)를 실제 단원 ID로 바꾸고, 모르는 참조의 문항은 빼고 알린다", async () => {
    const ctx = empty();
    ctx.chapters.push({ chapter_id: "ch", course_id: ai.course_id, name: "탐색" });
    ctx.units.push(
      { unit_id: "u-a", chapter_id: "ch", name: "비정보 탐색", display_order: 1 },
      { unit_id: "u-b", chapter_id: "ch", name: "휴리스틱 탐색", display_order: 2 },
    );
    const { agent, calls } = agentWith({
      problem_sets: [
        { label: "2025 중간 기출", question_range_raw: "1-3", questions: [
          { label: "1번", unit_refs: ["U1"] }, { label: "2", unit_refs: ["U1", "U2", "U2"] }, { label: "3", unit_refs: ["U9"] },
        ] },
        { label: "빈 자료", question_range_raw: "1", questions: [{ label: "1", unit_refs: [] }] },
      ],
      warnings: [],
    });
    const r = await agent.parseProblemList(ai, "문제 텍스트", ctx);
    expect(String(calls[0]!.init.body)).toContain("U2: 휴리스틱 탐색");
    expect(r.problemSets.map((p) => p.label)).toEqual(["2025 중간 기출"]);
    expect(r.questions.map((q) => [q.label, q.unit_ids])).toEqual([["1", ["u-a"]], ["2", ["u-a", "u-b"]]]);
    expect(r.warnings).toEqual(expect.arrayContaining([expect.stringContaining("3번"), expect.stringContaining("빈 자료")]));
  });

  it("같은 자료에 같은 번호가 두 번 나오면 결과 전체를 거부하지 않고 뒤의 문항만 빼고 알린다", async () => {
    const ctx = empty();
    ctx.chapters.push({ chapter_id: "ch", course_id: ai.course_id, name: "탐색" });
    ctx.units.push({ unit_id: "u-a", chapter_id: "ch", name: "비정보 탐색", display_order: 1 });
    const { agent } = agentWith({
      problem_sets: [{ label: "교안 연습문제", question_range_raw: "3장 2 / 9장 2", questions: [
        { label: "2", unit_refs: ["U1"] }, { label: "2번", unit_refs: ["U1"] },
      ] }],
      warnings: [],
    });
    const r = await agent.parseProblemList(ai, "문제 텍스트", ctx);
    expect(r.questions.map((q) => q.label)).toEqual(["2"]);
    expect(r.warnings).toContainEqual(expect.stringContaining("같은 번호가 두 번"));
  });

  it("학습범위가 없으면 모델을 부르지 않는다", async () => {
    const { agent, calls } = agentWith({ problem_sets: [], warnings: [] });
    const r = await agent.parseProblemList(ai, "문제", empty());
    expect(r.questions).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});

describe("앱 에이전트 선택 (LLM_PROVIDER)", () => {
  it("gemini인데 키가 없으면 명확한 오류, 그 외에는 mock 해석을 쓴다", async () => {
    expect(() => createSwanAgent({ LLM_PROVIDER: "gemini" })).toThrow("GEMINI_API_KEY");
    const mockAgent = createSwanAgent({ LLM_PROVIDER: "mock" });
    const r = await mockAgent.parseSyllabus(ai, "SYLLABUS", "x", empty());
    expect(r.warnings.some((w) => w.startsWith("[mock]"))).toBe(true);
    expect(() => createSwanAgent({ LLM_PROVIDER: "gemini", GEMINI_API_KEY: "k" })).not.toThrow();
  });
});
