import { Course } from "@swan/contracts";
import { describe, expect, it, vi } from "vitest";
import { cleanHints, createGeminiAgent, createGeminiClient, groupingProblems, joinedNameProblems, mergeDuplicateNames, reuseGrouping, sameNameKey, GEMINI_DEFAULT_MODEL, GEMINI_LIMITS, usageFromMetadata, workloadsFromWeekNumbers } from "./gemini";
import {
  AgentInputError,
  AgentOutputError,
  AgentTimeoutError,
  AgentUnavailableError,
  createSwanAgent,
  type PlanContext,
  type SwanAgent,
  withValidation,
} from "./index";

const ai = Course.parse({ course_id: "c-ai", name: "인공지능", exam_date: "2026-12-10" });
const empty = (): PlanContext => ({ courses: [ai], chapters: [], units: [], problemSets: [], questions: [] });

/**
 * Gemini generateContent 응답 모양의 가짜 fetch. 실제 API를 부르지 않는다.
 * 항목: 모델 JSON 객체 | { status, body } (HTTP 오류) | 함수 (던지면 네트워크·시간 초과, Response를 돌려도 됨)
 */
function fakeFetch(...bodies: (unknown | { status: number; body?: unknown } | (() => Response))[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  let i = 0;
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init! });
    const next = bodies[Math.min(i++, bodies.length - 1)] as { status?: number; body?: unknown };
    if (typeof next === "function") return (next as () => Response)();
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

  it("다시 시도해도 429·5xx면 '잠깐 안 됨'(재시도 가능)으로 나눠 던진다 (#198)", async () => {
    const quota = agentWith({ status: 429 }, { status: 429, body: { error: { status: "RESOURCE_EXHAUSTED", message: "quota" } } });
    const e429 = await quota.agent.parseSyllabus(ai, "SYLLABUS", "x", empty()).catch((e: unknown) => e);
    expect(e429).toBeInstanceOf(AgentUnavailableError);
    expect(e429).toMatchObject({ code: "AGENT_UNAVAILABLE", retryable: true, status: 429 });
    const down = agentWith({ status: 503 }, { status: 500 });
    expect(await down.agent.parseSyllabus(ai, "SYLLABUS", "x", empty()).catch((e: unknown) => e)).toMatchObject({ status: 500 });
    // 키·요청 형식 문제는 다시 시도해도 소용없는 우리 쪽 설정 문제라 일반 Error
    const badKey = agentWith({ status: 400, body: { error: { status: "INVALID_ARGUMENT", message: "API key not valid" } } });
    const e400 = await badKey.agent.parseSyllabus(ai, "SYLLABUS", "x", empty()).catch((e: unknown) => e);
    expect(e400).toBeInstanceOf(Error);
    expect(e400).not.toBeInstanceOf(AgentUnavailableError);
    expect(e400).not.toBeInstanceOf(AgentTimeoutError);
  });

  it("네트워크 오류는 한 번 다시 시도하고, 그래도 실패하면 '잠깐 안 됨'으로 던진다 (#198)", async () => {
    const offline = () => {
      throw new TypeError("fetch failed");
    };
    const recovered = agentWith(offline, { chapters: [{ name: "탐색", units: [{ name: "A" }] }], warnings: [] });
    await expect(recovered.agent.parseSyllabus(ai, "SYLLABUS", "x", empty())).resolves.toBeTruthy();
    const failed = agentWith(offline, offline);
    const err = await failed.agent.parseSyllabus(ai, "SYLLABUS", "x", empty()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentUnavailableError);
    expect(err).toMatchObject({ status: null, retryable: true });
    expect(failed.calls).toHaveLength(1 + GEMINI_LIMITS.retries);
  });

  it("시간 초과는 한 번 다시 시도하고, 그래도 넘으면 시간 초과로 던진다 (#198)", async () => {
    const slow = () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    };
    const { agent, calls } = agentWith(slow, slow);
    const err = await agent.parseSyllabus(ai, "SYLLABUS", "x", empty()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentTimeoutError);
    expect(err).toMatchObject({ code: "AGENT_TIMEOUT", retryable: true, timeoutMs: GEMINI_LIMITS.timeoutMs });
    expect(calls).toHaveLength(1 + GEMINI_LIMITS.retries);
    // 파일을 읽는 요청은 더 긴 시간 상한
    const file = agentWith(slow, slow);
    const input = { files: [{ name: "계획서.pdf", mime_type: "application/pdf" as const, data: new Uint8Array([1]) }] };
    expect(await file.agent.readSyllabus(ai, input, empty()).catch((e: unknown) => e)).toMatchObject({ timeoutMs: GEMINI_LIMITS.fileTimeoutMs });
  });

  it("결과에 토큰 사용량을 싣는다. 생각 토큰은 출력에 더한다 (#198)", async () => {
    const usageMetadata = { promptTokenCount: 1200, candidatesTokenCount: 300, thoughtsTokenCount: 50, totalTokenCount: 1550 };
    const reply = (json: unknown) => () =>
      new Response(JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(json) }] } }], usageMetadata }));
    const expected = { model: GEMINI_DEFAULT_MODEL, input_tokens: 1200, output_tokens: 350, total_tokens: 1550 };

    const syllabus = agentWith(reply({ chapters: [{ name: "탐색", units: [{ name: "A" }] }], warnings: [] }));
    const parsed = await syllabus.agent.parseSyllabus(ai, "SYLLABUS", "x", empty());
    expect(parsed.usage).toEqual(expected);

    const read = agentWith(reply({ chapters_in_source: true, structure_source: "SCHEDULE", scope_source: "USER_INPUT", chapters: [{ name: "탐색", units: [{ name: "A", week_numbers: [1] }] }], warnings: [] }));
    expect((await read.agent.readSyllabus(ai, { files: [], text: "1주 탐색" }, empty())).usage).toEqual(expected);

    const ctx = { ...empty(), chapters: parsed.chapters, units: parsed.units };
    const problems = agentWith(reply({ problem_sets: [{ label: "2025 기출", question_range_raw: "1", questions: [{ label: "1", unit_refs: ["U1"] }] }], warnings: [] }));
    expect((await problems.agent.parseProblemList(ai, "2025 기출 1번", ctx)).usage).toEqual(expected);

    // 응답에 사용량이 없으면 싣지 않는다
    const none = agentWith({ chapters: [{ name: "탐색", units: [{ name: "A" }] }], warnings: [] });
    expect(await none.agent.parseSyllabus(ai, "SYLLABUS", "x", empty())).not.toHaveProperty("usage");
  });

  it("사용량 계산: 빠진 값은 0, 합계가 없으면 더해서 채운다 (#198)", () => {
    expect(usageFromMetadata("m", undefined)).toBeUndefined();
    expect(usageFromMetadata("m", { promptTokenCount: 10, candidatesTokenCount: 4 })).toEqual({ model: "m", input_tokens: 10, output_tokens: 4, total_tokens: 14 });
    expect(usageFromMetadata("m", {})).toEqual({ model: "m", input_tokens: 0, output_tokens: 0, total_tokens: 0 });
  });

  it("출력이 틀려 거부해도, 이미 쓴 토큰 사용량은 에러에 실어 보낸다 (#198)", async () => {
    const usageMetadata = { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 };
    const bad = agentWith(() =>
      new Response(JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: '{"chapters":"아님"}' }] } }], usageMetadata })));
    const e1 = await bad.agent.parseSyllabus(ai, "SYLLABUS", "x", empty()).catch((e: unknown) => e);
    expect(e1).toBeInstanceOf(AgentOutputError);
    expect((e1 as AgentOutputError).usage).toMatchObject({ input_tokens: 10, output_tokens: 2, total_tokens: 12 });

    // 공통 검증(참조·소속)에서 거부된 경우도 같다
    const usage = { model: "m", input_tokens: 5, output_tokens: 1, total_tokens: 6 };
    const inner = {
      parseSyllabus: async () => ({ chapters: [{ chapter_id: "ch1", course_id: "다른과목", name: "탐색" }], units: [], warnings: [], usage }),
    } as unknown as SwanAgent;
    const e2 = await withValidation(inner).parseSyllabus(ai, "SYLLABUS", "x", empty()).catch((e: unknown) => e);
    expect(e2).toBeInstanceOf(AgentOutputError);
    expect((e2 as AgentOutputError).usage).toEqual(usage);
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

describe("실제 실라버스 파일·텍스트 직접 해석 (#166)", () => {
  const pdf = (name = "강의계획서.pdf", bytes = 1024) => ({ name, mime_type: "application/pdf" as const, data: new Uint8Array(bytes).fill(37) });
  const png = (name = "목차.png") => ({ name, mime_type: "image/png" as const, data: new Uint8Array([137, 80, 78, 71]) });
  type ReadChapter = { name: string; units: { name: string; week_numbers?: number[] }[] };
  const read = (scope_source: string, extra: { chapters?: ReadChapter[]; [k: string]: unknown } = {}) => {
    const chapters = extra.chapters ?? [{ name: "1. 탐색", units: [{ name: "1.1 비정보 탐색" }, { name: "1.2 휴리스틱 탐색" }] }];
    return {
      warnings: [], scope_source, chapters_in_source: true, structure_source: "SCHEDULE", ...extra,
      // 모델 응답에는 단원마다 week_numbers가 있다(없으면 빈 배열)
      chapters: chapters.map((c) => ({ ...c, units: c.units.map((u) => ({ week_numbers: [], ...u })) })),
    };
  };

  it("파일을 본문 앞에 함께 보내고(base64), 시험범위와 파일 이름을 지시에 넣는다", async () => {
    const { agent, calls } = agentWith(read("USER_INPUT"));
    const r = await agent.readSyllabus(ai, { files: [pdf(), png()], exam_scope: "3~7주차" }, empty());
    const body = JSON.parse(String(calls[0]!.init.body));
    const parts = body.contents[0].parts;
    expect(parts.slice(0, 2).map((p: { inlineData: { mimeType: string } }) => p.inlineData.mimeType)).toEqual(["application/pdf", "image/png"]);
    expect(parts[1].inlineData.data).toBe(Buffer.from([137, 80, 78, 71]).toString("base64"));
    expect(parts[2].text).toContain("시험범위: 3~7주차");
    expect(parts[2].text).toContain("강의계획서.pdf, 목차.png");
    expect(body.generationConfig.responseJsonSchema.properties).toHaveProperty("scope_source");
    expect(r.units.map((u) => [u.name, u.display_order])).toEqual([["1.1 비정보 탐색", 1], ["1.2 휴리스틱 탐색", 2]]);
    expect(r.warnings).toEqual([]);
  });

  it("시험범위를 못 찾아 전체를 넣었으면 확인을 안내하고, 계획서 범위를 따랐으면 알린다", async () => {
    const whole = await agentWith(read("WHOLE_COURSE")).agent.readSyllabus(ai, { files: [pdf()] }, empty());
    expect(whole.warnings).toContainEqual(expect.stringContaining("시험범위를 정하지 못해"));
    const doc = await agentWith(read("DOCUMENT")).agent.readSyllabus(ai, { files: [pdf()] }, empty());
    expect(doc.warnings).toContainEqual(expect.stringContaining("강의계획서에 적힌 시험범위"));
  });

  describe("원문에 대단원 구분이 없으면 묶기를 따로 맡긴다 (#221)", () => {
    const six = ["Stacks", "Queues", "Hash tables 1", "Hash tables 2", "Sorting", "Searching"];
    const flatRead = read("USER_INPUT", {
      chapters_in_source: false,
      chapters: [{ name: "자료구조", units: six.map((name, i) => ({ name, week_numbers: [i + 1] })) }],
    });
    const good = { groups: [{ name: "Linear data structures", units: [1, 2] }, { name: "Hash tables", units: [3, 4] }, { name: "Algorithms", units: [5, 6] }] };

    it("중단원 목록만 보내 대단원별 중단원 번호·이름을 받아 대단원을 만들고, 주차 근거와 순서는 그대로 둔다", async () => {
      const { agent, calls } = agentWith(flatRead, good);
      const r = await agent.readSyllabus(ai, { files: [pdf()] }, empty());
      expect(calls).toHaveLength(2);
      expect(JSON.parse(String(calls[0]!.init.body)).systemInstruction.parts[0].text).toContain("대단원은 다음 단계에서 따로 묶는다");
      const second = JSON.parse(String(calls[1]!.init.body));
      expect(second.systemInstruction.parts[0].text).toContain("모든 번호를 순서대로 정확히 한 번씩");
      expect(second.contents[0].parts[0].text).toContain("1. Stacks\n2. Queues");
      expect(second.contents[0].parts).toHaveLength(1); // 파일은 다시 보내지 않는다
      expect(r.chapters.map((c) => c.name)).toEqual(["Linear data structures", "Hash tables", "Algorithms"]);
      expect(r.units.map((u) => u.name)).toEqual(six);
      expect(r.units.map((u) => r.chapters.findIndex((c) => c.chapter_id === u.chapter_id))).toEqual([0, 0, 1, 1, 2, 2]);
      expect(r.workloads).toHaveLength(6);
      expect(r.warnings).toContainEqual(expect.stringContaining("내용에 맞춰 대단원을 묶고 이름을 붙였습니다"));
    });

    it("규칙을 어기면 무엇을 어겼는지 알려 한 번 더 요청하고, 고친 답을 쓴다", async () => {
      const { agent, calls } = agentWith(flatRead, { groups: [{ name: "Advanced Topics", units: [1, 2, 3, 4, 5, 6] }] }, good);
      const r = await agent.readSyllabus(ai, { files: [pdf()] }, empty());
      expect(calls).toHaveLength(3);
      const retry = JSON.parse(String(calls[2]!.init.body)).contents[0].parts[0].text as string;
      expect(retry).toContain("규칙을 어겼다");
      expect(retry).toContain("6개다");
      expect(retry).toContain("모호한 이름");
      expect(r.chapters.map((c) => c.name)).toEqual(["Linear data structures", "Hash tables", "Algorithms"]);
    });

    it("두 번 모두 번호가 틀리면 과목명 한 묶음으로 두고(첫 해석의 임시 이름을 쓰지 않음), 나누지 못했다고 알린다", async () => {
      const bad = { groups: [{ name: "Linear data structures", units: [1, 3] }] };
      const { agent, calls } = agentWith(flatRead, bad, bad);
      const r = await agent.readSyllabus(ai, { files: [pdf()] }, empty());
      expect(calls).toHaveLength(3); // 첫 해석 1 + 묶기 2 (재요청 1번까지)
      expect(r.chapters.map((c) => c.name)).toEqual(["인공지능"]);
      expect(r.units).toHaveLength(6);
      expect(r.warnings).toContainEqual(expect.stringContaining("대단원을 나누지 못해"));
    });

    it("번호·개수·대단원 수는 맞고 가벼운 위반(이름)만 끝내 남으면 위반이 가장 적은 답을 쓰되, 규칙을 다 지키지 못했다고 따로 알린다", async () => {
      const twoProblems = { groups: [{ name: "Other topics", units: [1, 2, 3] }, { name: "기타", units: [4, 5, 6] }] };
      const oneProblem = { groups: [{ name: "Linear data structures", units: [1, 2] }, { name: "Hash tables", units: [3, 4] }, { name: "Advanced", units: [5, 6] }] };
      const { agent, calls } = agentWith(flatRead, twoProblems, oneProblem);
      const r = await agent.readSyllabus(ai, { files: [pdf()] }, empty());
      expect(calls).toHaveLength(3);
      expect(r.chapters.map((c) => c.name)).toEqual(["Linear data structures", "Hash tables", "Advanced"]);
      expect(r.warnings).toContainEqual(expect.stringContaining("규칙을 다 지키지 못했습니다"));
      expect(r.warnings.some((w) => w.includes("내용에 맞춰 대단원을 묶고 이름을 붙였습니다"))).toBe(false);
    });

    it("혼자인 대단원(중단원이 그 자체로 큰 주제)도 정상으로 쓰고, 대단원 수 범위를 숫자로 주지 않는다 (#226)", async () => {
      const topics = ["Search", "Games", "Logic", "Probability", "Learning", "Planning"];
      const read6 = read("USER_INPUT", { chapters_in_source: false, chapters: [{ name: "x", units: topics.map((name, i) => ({ name, week_numbers: [i + 1] })) }] });
      const singles = { groups: topics.map((name, i) => ({ name, units: [i + 1] })) };
      const { agent, calls } = agentWith(read6, singles);
      const r = await agent.readSyllabus(ai, { files: [pdf()] }, empty());
      expect(calls).toHaveLength(2);
      expect(r.chapters.map((c) => c.name)).toEqual(topics);
      const sent = JSON.parse(String(calls[1]!.init.body));
      expect(sent.contents[0].parts[0].text).not.toContain("대단원 수:");
      expect(sent.systemInstruction.parts[0].text).toContain("혼자 대단원이 된다. 이것은 예외가 아니라 정상이다");
    });

    it("인공지능 \"Games 부터\": 다른 분야를 and로 이어 붙인 대단원(\"Game theory and probability\")은 고쳐 달라고 다시 요청하고, 큰 주제 목록을 묶기 단계에 넘긴다 (#226)", async () => {
      const units = ["Games", "Bayesian networks 1", "Bayesian networks 2", "Propositional logic", "First-order logic", "RNN, Attention", "Transformer and LLM"];
      const hints = ["Machine Learning", "Search algorithms", "Markov Decision Process", "Reinforcement Learning", "Games", "Bayesian network", "Logic", "Transformer and LLM"];
      const first = read("USER_INPUT", { chapters_in_source: false, topic_hints: hints, chapters: [{ name: "강의진도계획", units: units.map((name, i) => ({ name, week_numbers: [i + 9] })) }] });
      const merged = { groups: [{ name: "Game theory and probability", units: [1, 2, 3] }, { name: "Logic and deep learning", units: [4, 5, 6, 7] }] };
      const fixed = { groups: [
        { name: "Games", units: [1] }, { name: "Bayesian network", units: [2, 3] }, { name: "Logic", units: [4, 5] }, { name: "Transformer and LLM", units: [6, 7] },
      ] };
      const { agent, calls } = agentWith(first, merged, fixed);
      const r = await agent.readSyllabus(ai, { files: [pdf()], exam_scope: "기말고사, Games 부터" }, empty());
      expect(calls).toHaveLength(3);
      const firstGroup = JSON.parse(String(calls[1]!.init.body)).contents[0].parts[0].text as string;
      expect(firstGroup).toContain("큰 주제 목록(강의계획서 원문): Machine Learning / Search algorithms / Markov Decision Process / Reinforcement Learning / Games / Bayesian network / Logic / Transformer and LLM");
      const retry = JSON.parse(String(calls[2]!.init.body)).contents[0].parts[0].text as string;
      expect(retry).toContain("\"Game theory and probability\"은 두 주제를 이어 붙인 이름");
      expect(retry).toContain("\"Logic and deep learning\"은 두 주제를 이어 붙인 이름");
      expect(r.chapters.map((c) => c.name)).toEqual(["Games", "Bayesian network", "Logic", "Transformer and LLM"]);
      expect(r.warnings).toContainEqual(expect.stringContaining("내용에 맞춰 대단원을 묶고 이름을 붙였습니다"));
    });

    it("큰 주제 목록 다듬기: 번호·끝 문장부호·빈 이름·과목명·중복을 빼고 최대 20개 (#226)", () => {
      expect(cleanHints(["1. Machine Learning,", " ", "인공지능", "machine learning", "Games."], "인공지능")).toEqual(["Machine Learning", "Games"]);
      expect(cleanHints(undefined, "x")).toEqual([]);
      expect(cleanHints(Array.from({ length: 30 }, (_, i) => `T${i}`), "x")).toHaveLength(20);
    });

    it("대단원당 6개 이상인 답은 끝내 남아도 쓰지 않는다 (개수는 반드시 지킴)", async () => {
      const tooBig = { groups: [{ name: "Data structures", units: [1, 2, 3, 4, 5, 6] }] };
      const { agent } = agentWith(flatRead, tooBig, tooBig);
      const r = await agent.readSyllabus(ai, { files: [pdf()] }, empty());
      expect(r.chapters.map((c) => c.name)).toEqual(["인공지능"]);
      expect(r.warnings).toContainEqual(expect.stringContaining("대단원을 나누지 못해"));
    });

    it("같은 내용을 다시 올려 앞의 묶음(previous)을 받았고 중단원 이름·순서가 같으면, 묶기를 다시 맡기지 않고 그 묶음을 쓴다 (#187 결정성)", async () => {
      const previous = { chapters: [{ name: "선형 자료구조", units: ["Stacks", "Queues"] }, { name: "해시", units: ["Hash tables 1", "Hash tables 2"] }, { name: "알고리즘", units: ["Sorting", "Searching"] }] };
      const { agent, calls } = agentWith(flatRead, good);
      const r = await agent.readSyllabus(ai, { files: [pdf()], previous }, empty());
      expect(calls).toHaveLength(1); // 첫 해석만
      expect(r.chapters.map((c) => c.name)).toEqual(["선형 자료구조", "해시", "알고리즘"]);
      expect(r.warnings).toContainEqual(expect.stringContaining("앞서 묶은 대단원을 그대로"));
      // 뽑은 중단원이 달라졌으면 앞의 묶음을 쓰지 않고 다시 묶음
      const changed = { chapters: [{ name: "x", units: ["Stacks", "Queues", "Hash tables 1"] }] };
      const again = agentWith(flatRead, good);
      await again.agent.readSyllabus(ai, { files: [pdf()], previous: changed }, empty());
      expect(again.calls).toHaveLength(2);
    });

    it("묶기에 실패해 저장된 한 묶음(FAILED)이나 대단원당 6개 이상인 묶음은 다시 올려도 재사용하지 않고 새로 묶는다 (#222 리뷰)", async () => {
      const failed = { chapters: [{ name: "인공지능", units: six }] };
      const retry = agentWith(flatRead, good);
      const r = await retry.agent.readSyllabus(ai, { files: [pdf()], previous: failed }, empty());
      expect(retry.calls).toHaveLength(2); // 첫 해석 + 다시 묶기
      expect(r.chapters.map((c) => c.name)).toEqual(["Linear data structures", "Hash tables", "Algorithms"]);
      expect(r.warnings.some((w) => w.includes("앞서 묶은 대단원을 그대로"))).toBe(false);
      const seven = [...six, "Graphs"];
      expect(reuseGrouping(seven, { chapters: [{ name: "A", units: seven.slice(0, 1) }, { name: "B", units: seven.slice(1) }] })).toBeNull();
      // 성공한 묶음(PARTIAL 포함)은 그대로 다시 씀 — 안내 문구에 그렇게 적는다
      expect(reuseGrouping(six, { chapters: [{ name: "A", units: six.slice(0, 3) }, { name: "B", units: six.slice(3) }] })).toEqual([{ name: "A", units: [1, 2, 3] }, { name: "B", units: [4, 5, 6] }]);
      // 중단원이 하나뿐이면 대단원 하나가 정상
      expect(reuseGrouping(["Stacks"], { chapters: [{ name: "자료구조", units: ["Stacks"] }] })).toEqual([{ name: "자료구조", units: [1] }]);
    });

    it("이어 붙인 이름만 끝내 남은 답(예: \"Probability and Statistics\")은 한 번 더 요청하되, 규칙을 지킨 답(CLEAN)으로 쓴다 (#222 재리뷰 2)", async () => {
      const units = ["Probability", "Statistics", "Regression"];
      const first = read("USER_INPUT", { chapters_in_source: false, chapters: [{ name: "x", units: units.map((name, i) => ({ name, week_numbers: [i + 1] })) }] });
      const joined = { groups: [{ name: "Probability and Statistics", units: [1, 2] }, { name: "Regression", units: [3] }] };
      const { agent, calls } = agentWith(first, joined, joined);
      const r = await agent.readSyllabus(ai, { files: [pdf()] }, empty());
      expect(calls).toHaveLength(3);
      expect(r.chapters.map((c) => c.name)).toEqual(["Probability and Statistics", "Regression"]);
      expect(r.warnings).toContainEqual(expect.stringContaining("내용에 맞춰 대단원을 묶고 이름을 붙였습니다"));
      expect(r.warnings.some((w) => w.includes("규칙을 다 지키지 못했습니다"))).toBe(false);
    });

    it("모델이 정상으로 한 대단원에 묶은 결과(과목명이 아닌 이름)는 다시 올리면 그대로 쓴다 — 과목명 한 묶음(FAILED)만 새로 묶음 (#222 재리뷰 3)", () => {
      const three = ["Hash tables 1", "Hash tables 2", "Hash tables 3"];
      expect(reuseGrouping(three, { chapters: [{ name: "Hash tables", units: three }] }, "자료구조")).toEqual([{ name: "Hash tables", units: [1, 2, 3] }]);
      expect(reuseGrouping(three, { chapters: [{ name: "자료구조", units: three }] }, "자료구조")).toBeNull();
    });

    it("PARTIAL 안내에 같은 파일을 다시 올려도 같은 묶음을 쓴다고 적는다 (#222 리뷰)", async () => {
      const twoProblems = { groups: [{ name: "Other topics", units: [1, 2, 3] }, { name: "기타", units: [4, 5, 6] }] };
      const { agent } = agentWith(flatRead, twoProblems, twoProblems);
      const r = await agent.readSyllabus(ai, { files: [pdf()] }, empty());
      expect(r.warnings).toContainEqual(expect.stringContaining("같은 파일을 다시 올려도 이 묶음을 그대로 쓰니"));
    });

    it("묶기 요청이 실패해도(한도 초과 등) 처음 해석은 버리지 않는다", async () => {
      const { agent } = agentWith(flatRead, { status: 400, body: { error: { message: "bad" } } });
      const r = await agent.readSyllabus(ai, { files: [pdf()] }, empty());
      expect(r.units).toHaveLength(6);
    });

    it("원문에 대단원이 있거나(장·Part) 진도표 없는 목록이면 묶기를 다시 맡기지 않는다", async () => {
      const withChapters = agentWith(read("USER_INPUT"));
      await withChapters.agent.readSyllabus(ai, { files: [pdf()] }, empty());
      expect(withChapters.calls).toHaveLength(1);
      const outline = agentWith(read("WHOLE_COURSE", { structure_source: "OUTLINE", chapters_in_source: false }));
      await outline.agent.readSyllabus(ai, { files: [pdf()] }, empty());
      expect(outline.calls).toHaveLength(1);
    });

    it("검사: 번호 순서·빠짐, 대단원당 5개 이하, 모호한 이름, 중단원과 같은 언어, 이어 붙인 이름 — 대단원 수 상한은 없음 (#226)", () => {
      expect(groupingProblems(six, good.groups)).toEqual([]);
      expect(groupingProblems(six, [{ name: "A", units: [1, 2, 4] }, { name: "B", units: [3, 5, 6] }])[0]).toContain("순서대로 한 번씩");
      expect(groupingProblems(six, [{ name: "A", units: [1, 2] }])[0]).toContain("[1, 2]였다");
      // 혼자인 대단원은 정상이지만, 번호만 다른 같은 주제("Hash tables 1"·"2")가 이웃해 있는데 갈라 놓으면 위반 (#222 재리뷰 1)
      expect(groupingProblems(six, [1, 2, 3, 4, 5, 6].map((u) => ({ name: `T${u}`, units: [u] })))).toEqual([expect.stringContaining("번호만 다른 같은 주제")]);
      expect(groupingProblems(["Stacks", "Queues", "Sorting"], [1, 2, 3].map((u) => ({ name: `T${u}`, units: [u] })))).toEqual([]);
      expect(groupingProblems(["Bayesian networks 1", "Bayesian networks 2", "Logic"], [{ name: "Bayesian networks", units: [1, 2] }, { name: "Logic", units: [3] }])).toEqual([]);
      // 이어 붙인 이름(따로 검사): 서로 다른 주제를 and·&·및·쉼표로 이으면 위반, 원래 한 주제의 이름(중단원 이름·큰 주제 목록에 있음)이면 허용
      const ai7 = ["Games", "Bayesian networks 1", "RNN, Attention", "Transformer and LLM"];
      expect(joinedNameProblems(ai7, [{ name: "Game theory and probability", units: [1, 2] }, { name: "Deep learning", units: [3, 4] }])).toEqual([expect.stringContaining("이어 붙인 이름")]);
      expect(joinedNameProblems(ai7, [{ name: "Games", units: [1] }, { name: "Bayesian networks", units: [2] }, { name: "RNN, Attention", units: [3] }, { name: "Transformer and LLM", units: [4] }])).toEqual([]);
      expect(joinedNameProblems(ai7, [{ name: "Games", units: [1, 2] }, { name: "Transformers & LLMs", units: [3, 4] }], ["Transformer and LLM"])).toEqual([expect.stringContaining("이어 붙인 이름")]);
      expect(joinedNameProblems(["수요", "공급"], [{ name: "수요 및 공급", units: [1, 2] }], ["수요 및 공급"])).toEqual([]);
      // 오탐 사례(통용 이름)도 잡힘 — 그래서 PARTIAL 판정에는 넣지 않는다 (아래 regroup 테스트)
      expect(joinedNameProblems(["Probability", "Statistics"], [{ name: "Probability and Statistics", units: [1, 2] }])).toHaveLength(1);
      // 한국어 "와/과"는 보지 않음 (구현 가정)
      expect(joinedNameProblems(["수요 이론", "공급 이론"], [{ name: "수요와 공급", units: [1, 2] }])).toEqual([]);
      expect(groupingProblems(six, [{ name: "Data structures", units: [1, 2, 3, 4, 5, 6] }])[0]).toContain("6개다");
      expect(groupingProblems(six, [{ name: "Other topics", units: [1, 2] }, { name: "자료구조", units: [3, 4, 5, 6] }])).toEqual([
        expect.stringContaining("모호한 이름"), expect.stringContaining("다른 언어"),
      ]);
      expect(groupingProblems(["수요 이론", "공급 이론"], [{ name: "Market theory", units: [1, 2] }])[0]).toContain("한국어로");
      expect(groupingProblems(["수요 이론", "공급 이론"], [{ name: "시장 이론", units: [1, 2] }])).toEqual([]);
    });
  });

  it("외부 AI 텍스트(짭라버스) 해석도 대단원 구분이 없으면 내용에 맞춰 묶도록 지시한다 (#221)", async () => {
    const { agent, calls } = agentWith({ chapters: [{ name: "탐색", units: [{ name: "A" }] }], warnings: [] });
    await agent.parseSyllabus(ai, "PSEUDO_SYLLABUS", "1. A", empty());
    const system = JSON.parse(String(calls[0]!.init.body)).systemInstruction.parts[0].text as string;
    expect(system).toContain("연속된 중단원끼리 묶어 대단원을 만들고 이름을 짓는다");
    expect(system).not.toContain("대단원 하나에 모든 중단원을 넣고");
  });

  it("장·절 번호로 된 진도표는 장 = 대단원, 절 = 중단원이고, 제목은 번호 옆에 붙인다", async () => {
    const { agent, calls } = agentWith(read("WHOLE_COURSE", {
      chapters: [
        { name: "Chapter 1 Vectors and matrices", units: [{ name: "1.1" }, { name: "1.2" }] },
        { name: "Chapter 3", units: [{ name: "3.2 Partial derivatives" }] },
      ],
    }));
    const r = await agent.readSyllabus(ai, { files: [pdf()] }, empty());
    expect(r.chapters.map((c) => c.name)).toEqual(["Chapter 1 Vectors and matrices", "Chapter 3"]);
    expect(r.units.map((u) => u.name)).toEqual(["1.1", "1.2", "3.2 Partial derivatives"]);
    const system = JSON.parse(String(calls[0]!.init.body)).systemInstruction.parts[0].text as string;
    expect(system).toContain("장이 대단원, 절이 중단원");
    expect(system).toContain('"1.2 Partial derivatives"');
    expect(system).toContain("주차마다 학습 주제 이름만 있으면 그 주제가 중단원");
  });

  it("원문에 대단원이 있으면 그 구분을 그대로 쓴다", async () => {
    const { agent } = agentWith(read("USER_INPUT"));
    const r = await agent.readSyllabus(ai, { files: [pdf()], exam_scope: "기말고사" }, empty());
    expect(r.chapters.map((c) => c.name)).toEqual(["1. 탐색"]);
    expect(r.warnings.some((w) => w.includes("대단원 구분이 없어"))).toBe(false);
  });

  it("모델은 단원이 나온 주차 번호만 내고, 주 수는 코드가 그 주차에 함께 나온 단원 수로 나눠 계산한다 (#184)", async () => {
    const { agent, calls } = agentWith(read("USER_INPUT", {
      chapters: [{ name: "Chapter 1 Vectors and matrices", units: [
        { name: "1.1", week_numbers: [1] }, { name: "1.2", week_numbers: [1] }, // 1주차에 둘이 함께 → 각 0.5주
        { name: "1.4", week_numbers: [2, 3] }, // 2주차 혼자(1) + 3주차 둘이(0.5)
        { name: "1.5", week_numbers: [3, 3] }, // 같은 주차를 두 번 적어도 한 번으로
        { name: "1.8", week_numbers: [] }, // 진도표에 없음 → 근거 없음
        { name: "1.9", week_numbers: [0, 2.5] }, // 주차가 아닌 값은 버림
      ] }],
    }));
    const r = await agent.readSyllabus(ai, { files: [pdf()] }, empty());
    const idOf = (name: string) => r.units.find((u) => u.name === name)!.unit_id;
    expect(r.workloads).toEqual([
      { unit_id: idOf("1.1"), weeks: 0.5 }, { unit_id: idOf("1.2"), weeks: 0.5 },
      { unit_id: idOf("1.4"), weeks: 1.5 }, { unit_id: idOf("1.5"), weeks: 0.5 },
    ]);
    const schema = JSON.stringify(JSON.parse(String(calls[0]!.init.body)).generationConfig.responseJsonSchema);
    expect(schema).toContain("week_numbers");
    expect(schema).not.toContain("minutes");
  });

  describe("주차별 진도표가 없는 계획서 (#221)", () => {
    // 진도계획 칸이 비어 있고("See the syllabus.") 강의목표에만 번호 목록이 있는 계획서 (방어 처리)
    const finance = (extra: Record<string, unknown> = {}) => read("WHOLE_COURSE", {
      structure_source: "OUTLINE",
      chapters: [
        { name: "Interest rates and financial derivative pricing", units: [{ name: "Interest rates" }, { name: "Financial derivative pricing" }] },
        { name: "Applications to real assets", units: [{ name: "Applications to real assets" }, { name: "Patent valuation", week_numbers: [3] }] },
        { name: "Financial risk management", units: [{ name: "Financial risk management" }] },
      ],
      ...extra,
    });

    it("강의목표 목록 항목 = 대단원, 항목 안 주제 = 중단원으로 넣고, 진도표가 없었다고 알린다", async () => {
      const r = await agentWith(finance()).agent.readSyllabus(ai, { files: [pdf()] }, empty());
      expect(r.chapters.map((c) => c.name)).toEqual(["Interest rates and financial derivative pricing", "Applications to real assets", "Financial risk management"]);
      expect(r.units.map((u) => u.name)).toEqual(["Interest rates", "Financial derivative pricing", "Applications to real assets", "Patent valuation", "Financial risk management"]);
      expect(r.warnings).toContainEqual(expect.stringContaining("주차별 진도표가 없어"));
    });

    it("모델이 '진도표가 없어' 안내를 직접 적어도 코드 안내 하나만 남긴다", async () => {
      const r = await agentWith(finance({ warnings: ["강의계획서에 주차별 진도표가 없어 강의목표 항목으로 단원을 구성했습니다.", "다른 안내"] })).agent.readSyllabus(ai, { files: [pdf()] }, empty());
      expect(r.warnings.filter((w) => w.includes("진도표가 없어"))).toHaveLength(1);
      expect(r.warnings).toContain("다른 안내");
    });

    it("모델의 '진도표가 없어' 경고 중 단원 구성 안내만 거르고, 다른 내용(시험범위 확인 등)은 남긴다", async () => {
      const r = await agentWith(finance({ warnings: ["진도표가 없어 시험범위를 확인하지 못했습니다"] })).agent.readSyllabus(ai, { files: [pdf()] }, empty());
      expect(r.warnings).toContain("진도표가 없어 시험범위를 확인하지 못했습니다");
    });

    it("주차 근거가 없으므로 모델이 주차를 적어도 workloads를 붙이지 않는다", async () => {
      const r = await agentWith(finance()).agent.readSyllabus(ai, { files: [pdf()] }, empty());
      expect(r.workloads).toBeUndefined();
    });

    it("chapters_in_source를 false로 내도 목록 항목 구분은 과목명 한 묶음으로 합치지 않는다", async () => {
      const r = await agentWith(finance({ chapters_in_source: false })).agent.readSyllabus(ai, { files: [pdf()] }, empty());
      expect(r.chapters).toHaveLength(3);
      expect(r.warnings.some((w) => w.includes("대단원 구분이 없어"))).toBe(false);
    });

    it("지시에 진도표가 없을 때 강의목표·개요·목차에서 단원을 만드는 규칙과 출력 형식이 들어 있다", async () => {
      const { agent, calls } = agentWith(finance());
      await agent.readSyllabus(ai, { files: [pdf()] }, empty());
      const body = JSON.parse(String(calls[0]!.init.body));
      const system = body.systemInstruction.parts[0].text as string;
      expect(system).toContain("주차별 진도표가 없을 때");
      expect(system).toContain("강의목표");
      expect(system).toContain("주차 번호 없는 진도계획 목록");
      expect(system).toContain("날짜(예: \"9/2\", \"9/9\")나 차시"); // 날짜·차시로 나뉜 표는 진도표 (#222 리뷰)
      expect(system).toContain('"Patent valuation"');
      expect(body.generationConfig.responseJsonSchema.properties).toHaveProperty("structure_source");
    });

    it("진도표가 있으면(SCHEDULE) 안내 없이 지금처럼 주 수를 붙인다", async () => {
      const r = await agentWith(read("USER_INPUT", { chapters: [{ name: "1. 탐색", units: [{ name: "1.1", week_numbers: [1] }] }] })).agent.readSyllabus(ai, { files: [pdf()] }, empty());
      expect(r.workloads).toHaveLength(1);
      expect(r.warnings.some((w) => w.includes("진도표가 없어"))).toBe(false);
    });
  });

  describe("표기만 다른 같은 이름 합치기 (#221, 금융공학 15–16주차)", () => {
    it("앞 번호·끝 마침표·대소문자·복수형 차이를 같은 이름으로 본다", () => {
      expect(sameNameKey("5. Fintech businesses.")).toBe(sameNameKey("6. FinTech Business"));
      expect(sameNameKey("Credit Risk")).not.toBe(sameNameKey("Credit Derivatives"));
      expect(sameNameKey("품질의 기본 개념")).toBe("품질의 기본 개념");
    });

    it("글자 정보가 끊겨 앞에 붙은 접속사와 끝 마침표를 뗀다", () => {
      const r = mergeDuplicateNames([{ name: "6. FinTech Business.", units: [{ name: "or ML modelling in Finance", week_numbers: [15] }] }]);
      expect(r).toEqual([{ name: "6. FinTech Business", units: [{ name: "ML modelling in Finance", week_numbers: [15] }] }]);
    });

    it("대문자로 시작하는 정상 이름(OR models·AND gates)은 그대로 둔다 (#222 리뷰)", () => {
      const r = mergeDuplicateNames([{ name: "Operations research", units: [{ name: "OR models", week_numbers: [1] }, { name: "AND gates", week_numbers: [2] }] }]);
      expect(r[0]!.units.map((u) => u.name)).toEqual(["OR models", "AND gates"]);
    });

    it("reuseGrouping: 이름·순서가 같을 때만 번호 묶음으로 (표기 차이는 같은 이름)", () => {
      const prev = { chapters: [{ name: "A", units: ["Stacks", "Queues"] }, { name: "B", units: ["Sorting"] }] };
      expect(reuseGrouping(["stacks", "Queues.", "Sorting"], prev)).toEqual([{ name: "A", units: [1, 2] }, { name: "B", units: [3] }]);
      expect(reuseGrouping(["Queues", "Stacks", "Sorting"], prev)).toBeNull();
      expect(reuseGrouping(["Stacks"], undefined)).toBeNull();
    });

    it("같은 대단원은 앞의 이름으로 합치고, 그 안의 같은 중단원은 주차 근거를 합쳐 하나만 남긴다", () => {
      const r = mergeDuplicateNames([
        { name: "5. Portfolio Management", units: [{ name: "Risk Parity Model", week_numbers: [9] }] },
        { name: "5. Fintech businesses", units: [{ name: "Fintech businesses", week_numbers: [15] }] },
        { name: "6. FinTech Business", units: [{ name: "FinTech Business", week_numbers: [15, 16] }] },
      ]);
      expect(r).toEqual([
        { name: "5. Portfolio Management", units: [{ name: "Risk Parity Model", week_numbers: [9] }] },
        { name: "5. Fintech businesses", units: [{ name: "Fintech businesses", week_numbers: [15, 16] }] },
      ]);
    });

    it("readSyllabus 결과에 적용돼 중복 대단원·중단원이 생기지 않는다", async () => {
      const { agent } = agentWith(read("WHOLE_COURSE", { chapters: [
        { name: "Fintech businesses", units: [{ name: "Fintech businesses", week_numbers: [15] }] },
        { name: "FinTech Business", units: [{ name: "FinTech Business", week_numbers: [15, 16] }] },
      ] }));
      const r = await agent.readSyllabus(ai, { files: [pdf()] }, empty());
      expect(r.chapters).toHaveLength(1);
      expect(r.units).toHaveLength(1);
      expect(r.workloads).toEqual([{ unit_id: r.units[0]!.unit_id, weeks: 2 }]);
    });
  });

  it("세 단원이 한 주를 나누면 소수 둘째 자리로 맞춘다", () => {
    const units = ["a", "b", "c"].map((id, i) => ({ unit_id: id, chapter_id: "ch", name: id, display_order: i + 1 }));
    expect(workloadsFromWeekNumbers(units as never, [[1], [1], [1, 2]])).toEqual([
      { unit_id: "a", weeks: 0.33 }, { unit_id: "b", weeks: 0.33 }, { unit_id: "c", weeks: 1.33 },
    ]);
  });

  it("주 수가 하나도 없으면 workloads를 붙이지 않는다", async () => {
    const r = await agentWith(read("USER_INPUT")).agent.readSyllabus(ai, { files: [pdf()] }, empty());
    expect(r.workloads).toBeUndefined();
  });

  it("파일 없이 붙여넣은 강의계획서 텍스트만으로도 읽는다", async () => {
    const { agent, calls } = agentWith(read("DOCUMENT"));
    await agent.readSyllabus(ai, { files: [], text: "3주차 비정보 탐색 / 4주차 휴리스틱 탐색" }, empty());
    const parts = JSON.parse(String(calls[0]!.init.body)).contents[0].parts;
    expect(parts).toHaveLength(1);
    expect(parts[0].text).toContain("3주차 비정보 탐색");
  });

  it.each([
    ["아무것도 없음", { files: [] }, "하나 이상"],
    ["파일 6개", { files: Array.from({ length: 6 }, (_, i) => png(`p${i}.png`)) }, "최대 5개"],
    ["지원하지 않는 형식", { files: [{ name: "a.docx", mime_type: "application/msword", data: new Uint8Array([1]) }] }, "PDF·PNG·JPEG·WebP"],
    ["빈 파일", { files: [{ ...pdf(), data: new Uint8Array() }] }, "빈 파일"],
    ["합계 20MB 초과", { files: [pdf("a.pdf", 11 * 1024 * 1024), pdf("b.pdf", 10 * 1024 * 1024)] }, "20MB"],
    ["시험범위 200자 초과", { files: [pdf()], exam_scope: "가".repeat(201) }, "200자"],
  ])("%s → 모델을 부르기 전에 입력 오류", async (_name, input, message) => {
    const { agent, calls } = agentWith(read("USER_INPUT"));
    await expect(agent.readSyllabus(ai, input as never, empty())).rejects.toThrow(message);
    await expect(agent.readSyllabus(ai, input as never, empty())).rejects.toBeInstanceOf(AgentInputError);
    expect(calls).toHaveLength(0);
  });

  it("LLM_PROVIDER가 gemini가 아니면 파일을 읽지 않고 mock 예시를 돌려준다고 알린다", async () => {
    const r = await createSwanAgent({ LLM_PROVIDER: "mock" }).readSyllabus(ai, { files: [pdf()] }, empty());
    expect(r.warnings).toContainEqual(expect.stringContaining("[mock] 올린 파일"));
    expect(r.units.length).toBeGreaterThan(0);
  });
});
