/**
 * Gemini 연결 (#5 결정: gemini-3.5-flash-lite, 구조화 출력) — #164
 *
 * - 외부 AI 텍스트 해석(F02·F03)을 Gemini로 한다. 응답은 JSON 스키마로 형식을 지정하고 zod로 다시 확인한다.
 * - ID는 모델이 아니라 코드가 만든다. 결과는 바깥의 withValidation(zod + validatePlanData)을 한 번 더 통과한다.
 * - 최초 과업(F04)은 규칙 기반 정책이다. 사용자 추가 요청(F09)은 결정 #172로 제거했다.
 *
 * 구현 가정(#164 운영 한도 결정 전): 요청당 타임아웃 30초, 429·5xx·네트워크 오류만 1번 다시 시도,
 *   붙여넣은 텍스트는 최대 50,000자, 응답 최대 8,192토큰. 키와 원문은 기록하지 않는다.
 * - 다시 시도해도 실패하면 종류별로 던진다(#198): 시간 초과 → AgentTimeoutError, 네트워크·429·5xx → AgentUnavailableError,
 *   그 밖의 HTTP 오류(키·요청 형식 문제) → 일반 Error. 결과에는 토큰 사용량(usage)을 싣는다.
 * - 실제 실라버스(#166): 강의계획서 파일(PDF·이미지)·텍스트를 직접 읽는다. 파일은 요청 본문에 함께 보내고(inline),
 *   시험범위 입력 → 계획서에 적힌 범위 → 전체 순서로 범위를 정한다. 파일 요청은 시간이 더 걸려 타임아웃 90초(구현 가정).
 * TODO(LLM 파트): 최초 생성 전 자연어 요청(interpretRequest, #105) 연결.
 */
import { randomUUID } from "node:crypto";
import type { Chapter, Course, ProblemSet, QuestionItem, StudyUnit } from "@swan/contracts";
import { z } from "zod";
import { createRuleBasedAgent } from "./rule-based";
import type { AgentUsage, ParseProblemListResult, ParseSyllabusResult, PlanContext, SwanAgent, SyllabusFile, UnitWorkload } from "./types";
import { AgentInputError, AgentOutputError, AgentTimeoutError, AgentUnavailableError } from "./validated";

/** #5에서 정한 모델. `gemini-3.5-flash`는 다른 모델(3.6 Flash)로 넘어가므로 쓰지 않는다. */
export const GEMINI_DEFAULT_MODEL = "gemini-3.5-flash-lite";
const API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
export const GEMINI_LIMITS = Object.freeze({ timeoutMs: 30_000, fileTimeoutMs: 90_000, retries: 1, maxInputChars: 50_000, maxOutputTokens: 8192 });

export interface GeminiClientOptions {
  apiKey: string;
  model?: string;
  /** 테스트에서 실제 API 대신 가짜 응답을 넣을 때 */
  fetch?: typeof fetch;
}

type Step = AgentOutputError["step"];

interface GeminiUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  totalTokenCount?: number;
}
interface GeminiResponse {
  candidates?: { finishReason?: string; content?: { parts?: { text?: string; thought?: boolean }[] } }[];
  usageMetadata?: GeminiUsageMetadata;
}

/** Gemini usageMetadata → 토큰 사용량. 응답에 없으면 undefined */
export function usageFromMetadata(model: string, m: GeminiUsageMetadata | undefined): AgentUsage | undefined {
  if (!m) return undefined;
  const count = (n: number | undefined) => (Number.isInteger(n) && n! > 0 ? n! : 0);
  const input = count(m.promptTokenCount);
  const output = count(m.candidatesTokenCount) + count(m.thoughtsTokenCount);
  return { model, input_tokens: input, output_tokens: output, total_tokens: count(m.totalTokenCount) || input + output };
}

/** JSON 스키마로 응답 형식을 지정해 Gemini를 한 번 부르고, zod로 다시 확인한 값을 돌려준다. */
export function createGeminiClient(opts: GeminiClientOptions) {
  if (!opts.apiKey) throw new Error("GEMINI_API_KEY가 비어 있습니다. 저장소 루트 .env에 키를 넣으세요");
  const model = opts.model || GEMINI_DEFAULT_MODEL;
  const doFetch = opts.fetch ?? fetch;

  async function call(body: unknown, timeoutMs: number): Promise<GeminiResponse> {
    for (let attempt = 0; ; attempt++) {
      const last = attempt >= GEMINI_LIMITS.retries;
      let res: Response;
      try {
        res = await doFetch(`${API_BASE}/${model}:generateContent`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": opts.apiKey },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
        // 본문을 받는 도중에도 시간이 넘을 수 있어 같은 try 안에서 읽는다
        if (res.ok) return (await res.json()) as GeminiResponse;
      } catch (e) {
        if (!last) continue;
        if ((e as Error)?.name === "TimeoutError") {
          throw new AgentTimeoutError(`Gemini 응답이 ${timeoutMs / 1000}초 안에 오지 않았습니다`, timeoutMs);
        }
        throw new AgentUnavailableError(`Gemini 호출 실패(네트워크): ${(e as Error)?.message ?? String(e)}`);
      }
      const retryable = res.status === 429 || res.status >= 500;
      if (retryable && !last) continue;
      const detail = await res.json().then((d: { error?: { status?: string; message?: string } }) => d.error, () => undefined);
      const message = `Gemini 호출 실패(HTTP ${res.status}${detail?.status ? ` ${detail.status}` : ""}): ${(detail?.message ?? "").slice(0, 200)}`;
      throw retryable ? new AgentUnavailableError(message, res.status) : new Error(message);
    }
  }

  return {
    model,
    /** files가 있으면 텍스트 앞에 파일(PDF·이미지)을 함께 보낸다. 확인한 값과 토큰 사용량(#198)을 돌려준다 */
    async generateJson<T>(step: Step, schema: z.ZodType<T>, system: string, user: string, files: SyllabusFile[] = []): Promise<{ value: T; usage?: AgentUsage }> {
      const { $schema: _, ...jsonSchema } = z.toJSONSchema(schema) as Record<string, unknown>;
      const fileParts = files.map((f) => ({ inlineData: { mimeType: f.mime_type, data: Buffer.from(f.data).toString("base64") } }));
      const data = (await call({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: "user", parts: [...fileParts, { text: user }] }],
        generationConfig: { responseMimeType: "application/json", responseJsonSchema: jsonSchema, maxOutputTokens: GEMINI_LIMITS.maxOutputTokens },
      }, files.length ? GEMINI_LIMITS.fileTimeoutMs : GEMINI_LIMITS.timeoutMs));
      const usage = usageFromMetadata(model, data.usageMetadata);
      const candidate = data.candidates?.[0];
      const text = (candidate?.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? "").join("");
      const fail = (message: string) => new AgentOutputError(step, [{ code: "SCHEMA", message }], usage);
      if (!text) throw fail(`모델 응답이 비어 있습니다 (finishReason: ${candidate?.finishReason ?? "없음"})`);
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        throw fail(`모델 응답이 JSON이 아닙니다 (finishReason: ${candidate?.finishReason ?? "없음"})`);
      }
      const parsed = schema.safeParse(json);
      if (!parsed.success) throw fail(`모델 응답 형식 오류: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(" / ")}`);
      return { value: parsed.data, ...(usage ? { usage } : {}) };
    },
  };
}
export type GeminiClient = ReturnType<typeof createGeminiClient>;

// ── 모델이 채우는 형식 (ID 없음: ID는 코드가 만든다) ──
const Name = z.string().trim().min(1);
const SyllabusOutput = z.object({
  chapters: z.array(z.object({ name: Name, units: z.array(z.object({ name: Name })) })),
  warnings: z.array(z.string()),
});
/** 실제 실라버스 직접 해석: 어느 근거로 시험범위를 정했는지 함께 받는다 */
const SyllabusReadOutput = SyllabusOutput.extend({
  // #184: 중단원이 진도표의 몇 주차 행에 나오는지(사실)만 받는다. 주 수 나눗셈·시간은 코드가 계산한다. 없으면 빈 배열
  chapters: z.array(z.object({ name: Name, units: z.array(z.object({ name: Name, week_numbers: z.array(z.number()) })) })),
  scope_source: z.enum(["USER_INPUT", "DOCUMENT", "WHOLE_COURSE"]),
  /** 원문에 대단원(장·Part 등 상위 구분)이 적혀 있었는지. false면 코드가 과목명 한 묶음으로 정한다 */
  chapters_in_source: z.boolean(),
  /**
   * #221: 단원을 무엇에서 뽑았는지. SCHEDULE = 주차별 진도표, OUTLINE = 진도표가 없어 강의목표·개요·목차의 주제 목록.
   * OUTLINE이면 주차 근거가 없으므로 코드가 workloads를 붙이지 않고 사용자에게 알린다.
   */
  structure_source: z.enum(["SCHEDULE", "OUTLINE"]),
  /**
   * #226: 강의목표·개요·교재 목차에 적힌 큰 주제 이름 목록(원문 순서). 대단원 묶기 단계에 이름 후보로 넘긴다. 없으면 빈 배열.
   * 묶기 단계는 중단원 이름만 보므로, 원문이 이미 나눠 둔 큰 주제(예: 인공지능 "Games, Bayesian network, Logic …")를 이 목록으로 전한다.
   */
  topic_hints: z.array(z.string()).default([]),
});
/** #221: 대단원 묶기 전용 단계. 대단원마다 중단원 번호(1부터)를 받고, 순서·빠짐·연속 여부는 코드가 검사한다 */
const GroupOutput = z.object({ groups: z.array(z.object({ name: Name, units: z.array(z.number().int()) })) });
const ProblemListOutput = z.object({
  problem_sets: z.array(z.object({
    label: Name,
    question_range_raw: Name,
    questions: z.array(z.object({ label: Name, unit_refs: z.array(z.string()) })),
  })),
  warnings: z.array(z.string()),
});

const SYLLABUS_SYSTEM = `너는 학습 계획 서비스 SWAN의 해석기다. 사용자가 붙여넣은 외부 AI의 실라버스 정리 텍스트를 대단원(chapters)과 중단원(units) 목록으로 옮긴다.
규칙:
- 텍스트에 나온 순서를 지킨다. 텍스트에 없는 단원을 만들거나 내용을 추측하지 않는다.
- 단원 이름은 원문의 제목만 쓴다. 번호(예: "1.1")는 있어도 되지만 "대단원"·"중단원" 같은 표시어는 빼고, 제목 뒤에 붙은 세부 주제 나열(콜론·괄호 뒤의 키워드 목록)과 출처(주차·교안 쪽수)도 쓰지 않는다.
- 소단원은 따로 단원으로 만들지 않는다.
- 시험범위가 표시되어 있으면 범위 안의 단원만 옮긴다.
- 대단원 구분이 없거나 뚜렷하지 않으면 내용이 이어지는 연속된 중단원끼리 묶어 대단원을 만들고 이름을 짓는다. 순서를 바꾸지 않고, 대단원 하나에 보통 2~5개 중단원을 넣으며, 모든 중단원을 대단원 하나에 몰아넣지 않는다. 대단원 이름은 묶인 중단원에 공통으로 나오는 말을 우선 쓰고, 없으면 그 분야에서 통용되는 짧은 이름을 원문과 같은 언어로 짓는다. 이렇게 지었으면 warnings에 \"대단원 구분이 없어 내용에 맞춰 대단원을 묶었습니다\"라고 한 문장 적는다.
- 빠졌거나 불명확한 부분은 warnings에 한국어 한 문장씩 적는다. 없으면 빈 배열.`;

const READ_SYLLABUS_SYSTEM = `너는 학습 계획 서비스 SWAN의 해석기다. 사용자가 올린 강의계획서(실라버스) 파일·텍스트를 직접 읽고, 시험범위에 해당하는 학습 내용을 대단원(chapters)과 중단원(units)으로 옮긴다.
규칙:
- 먼저 진도표가 어떤 방식으로 적혀 있는지 본다. 강의계획서의 순서를 유지한다.
- (가) 교재의 장·절 번호로 진도가 적혀 있으면(예: "Chapter 1 (Vectors and matrices), sections 1, 2, 4, 5", "3.2 극한") 장이 대단원, 절이 중단원이다. chapters_in_source는 true.
  - 대단원 이름: 원문의 장 표기에 장 제목이 있으면 번호 옆에 붙인다(예: "Chapter 1 Vectors and matrices"). 제목이 없으면 번호만 쓴다(예: "Chapter 3"). 원문에 장 표기 없이 절 번호만 있으면 "1장"처럼 장 번호만 쓴다.
  - 중단원 이름: "장번호.절번호"로 쓰고, 원문에 그 절의 제목이 있으면 번호 옆에 붙인다(예: 제목 없음 "1.2", 제목 있음 "1.2 Partial derivatives"). 절이 범위로 적혀 있으면(예: "sections 1–3") 그 사이 절을 하나씩 넣는다.
  - 절 없이 장만 적힌 주차는 그 장 이름 그대로 중단원 하나를 그 대단원 아래에 넣는다.
  - 진도표에 적힌 절만 넣는다. 번호가 건너뛰어도(예: "sections 1, 2, 4, 5") 빠진 절(1.3)은 넣지 않는다. 범위 표기일 때만 사이를 채운다.
  - 같은 장·절이 여러 주차에 나뉘어 나와도 한 번만 넣는다. 원문에 없는 장·절 제목을 교재 지식으로 채우지 않는다.
- (나) 장·절 번호 없이 주차마다 학습 주제 이름만 있으면 그 주제가 중단원이다.
  - 대단원: 원문에 중단원보다 한 단계 위의 이름 있는 구분(예: Part·단원군)이 명시되어 있으면 그 구분과 이름을 원문 그대로 쓰고 chapters_in_source는 true. 없으면 직접 묶지 말고 모든 중단원을 대단원 하나에 순서대로 넣고 chapters_in_source는 false로 둔다(대단원은 다음 단계에서 따로 묶는다).
  - 한 주차에 서로 다른 교재 장(章) 제목 둘이 "&"·"and"로 이어져 있으면(예: "The Seeing Brain & The Hearing Brain") 각각 중단원으로 나눈다("The Seeing Brain", "The Hearing Brain"). 한 주제의 이름에 원래 "and"가 들어 있으면(예: "Transformer and LLM", "Supply and demand") 나누지 않는다.
  - 주차 행 전체를 중단원 이름으로 쓰지 않는다.
- (가)·(나)이면 structure_source는 SCHEDULE.
- (다) 주차별 진도표가 없을 때: 진도계획이 주차 번호 없이 글머리표·번호 목록으로만 적혀 있거나, 진도계획 칸이 비어 있으면(예: "See the syllabus."·"추후 공지"만 있음) 단원을 비워 두지 말고 같은 자료에서 학습 내용을 나열한 부분으로 대단원>중단원을 만든다. structure_source는 OUTLINE, chapters_in_source는 true.
  - 찾을 곳(앞의 것 우선): 주차 번호 없는 진도계획 목록 → 교재 목차·장 목록 → 강의 개요·주요 내용·다루는 주제 → 강의목표·학습목표의 주제 목록(예: "For this, we explore: 1. … 2. …").
  - 목록의 각 항목(번호·글머리표 한 줄)이 대단원이다. 항목 순서를 지킨다.
  - 그 항목 안에 학습 주제가 둘 이상 나열되어 있으면(and·쉼표·"및"·괄호 속 e.g. 예시로 이어진 명사구) 각각이 중단원이다. 하나뿐이면 대단원과 같은 이름의 중단원 하나를 넣는다.
    예: "1. the basic theory of interest rates and financial derivative pricing," → 대단원 "Interest rates and financial derivative pricing", 중단원 "Interest rates", "Financial derivative pricing".
    예: "2. its applications to real assets (e.g., patent valuation)," → 대단원 "Applications to real assets", 중단원 "Applications to real assets", "Patent valuation".
    예: "- 공차설계, 품질손실 및 공정능력 (Tolerancing, Quality Loss, and Process Capability)" → 대단원 "공차설계, 품질손실 및 공정능력", 중단원 "공차설계", "품질손실", "공정능력".
  - 같은 제목을 다른 언어로 함께 적은 괄호(번역 병기)는 빼고 앞의 표기만 쓴다.
  - 이름은 항목 문장에서 학습 대상인 명사구만 원문 단어 그대로 뽑는다. "the basic theory of"·"introduction to"·"기초 이론"·"이해" 같은 앞뒤 꾸밈말, "its"·관사, 끝의 쉼표·마침표·"and"는 뺀다. 영어는 첫 글자만 대문자로 바꿔도 된다.
  - 문서에 적히지 않은 하위 주제를 그 과목의 일반 지식으로 만들지 않는다. 목표 문장 하나만 있고 목록이 없으면 그 문장의 명사구로 같은 규칙을 적용한다.
  - 학습 내용과 무관한 항목(강의 소개·선수과목·성적평가·과제·텀프로젝트·에이전트 구현 같은 실습 활동·장애학생 지원 등)은 넣지 않는다. 한 줄에 학습 주제와 함께 있으면 학습 주제만 남긴다.
  - 진도계획 칸에 목록이 있어도 주차 번호가 없으면 (다)이고 structure_source는 OUTLINE이다.
  - 단, 주차 번호 대신 날짜(예: "9/2", "9/9")나 차시(예: "1차시", "2차시")로 행이 나뉘어 강의 순서가 드러나면 진도표가 있는 것이다. (가)·(나)로 보고 week_numbers는 그 순서대로 1, 2, 3…을 매긴다(같은 주의 날짜·차시는 같은 번호).
  - week_numbers는 모두 빈 배열이다.
  - "진도표가 없어 목록·강의목표로 만들었다"는 안내는 코드가 붙이므로 warnings에 다시 쓰지 않는다.
- topic_hints: 강의목표·학습목표·강의 개요·교재 목차에 이 과목이 다루는 큰 주제가 목록이나 쉼표로 나열되어 있으면(예: "Machine Learning, Search algorithms, Markov Decision Process, …") 그 이름을 원문 표기·순서 그대로 적는다. 진도표의 주차 주제를 다시 옮기는 칸이 아니다. 그런 목록이 없으면 빈 배열이고, 지어내지 않는다.
- 강의 소개 주차의 "Course Introduction"·"강의 소개" 같은 말은 중단원 이름에서 빼고 학습 주제만 남긴다.
- 진도표가 표로 되어 있으면 표의 칸 안에 실제로 보이는 항목만 쓴다. PDF 글자 정보가 어긋나 강의목표 같은 다른 부분의 목록이 진도표 사이에 섞여 읽힐 수 있으니, 진도표가 있으면 강의목표·개요의 목록을 단원으로 넣지 않는다.
- 같은 번호의 대단원이 두 번 나오거나 같은 주제가 표기만 달리(단수·복수, 대소문자) 두 번 나오면 하나만 넣는다. 이름 끝의 마침표는 뺀다.
- 참고문헌 표기("(Ref: Chapter 12 of [H])", "(mimeo if available)" 같은 괄호)는 이름에서 뺀다.
- 학습 단원에 넣지 않는 것: 강의 소개·오리엔테이션, 행정 안내, 출석·평가 방법, 휴강, 시험 주차 자체, 과제 공지.
- 자료에 없는 내용(단원·주제)을 그 과목의 일반 지식으로 보충하지 않는다. 읽을 수 없거나 서로 맞지 않는 부분은 warnings에 적는다.
- 단원 이름의 제목 부분은 원문 표기 그대로 옮긴다. 번역하거나 맞춤법·대소문자를 고치지 않는다. (가)의 장 제목을 감싼 괄호만 벗겨 번호 옆에 붙인다. (다)는 그 항목의 이름 규칙을 따른다. 괄호나 콜론 뒤의 세부 키워드 목록, "N주차"·"대단원"·"중단원" 같은 표시어, 쪽수는 뺀다(예: "비정보 탐색 (BFS, DFS, 균일 비용)" → "비정보 탐색"). (나)에서는 교재 장 번호도 뺀다.
- 시험범위 결정:
  1. 사용자가 적은 "시험범위"가 있으면 그 범위 안의 단원만 넣고 scope_source는 USER_INPUT. "기말고사"처럼 시험 이름만 적었으면 계획서에 적힌 그 시험의 범위를 쓴다.
  2. 사용자가 적지 않았고 계획서에 시험이 하나뿐이면 그 범위를 따르고 DOCUMENT.
  3. 사용자가 적지 않았는데 계획서에 시험이 여러 개(중간·기말 등)라 어느 시험인지 알 수 없거나, 범위가 아예 없으면 고르지 말고 WHOLE_COURSE. 이때는 시험 주차 앞뒤를 가리지 않고 첫 주부터 마지막 주까지 모든 학습 주제를 빠짐없이 넣는다(중간고사 뒤의 주제도 포함). 시험이 여러 개였다면 warnings에 "강의계획서에 중간·기말 범위가 따로 있어 어느 시험인지 정하지 않았습니다"처럼 알린다.
- 사용자가 적은 범위가 계획서와 맞지 않거나 애매하면 가장 그럴듯하게 고르고, warnings에 어떻게 해석했는지 적는다.
- 여러 파일이 있으면 함께 읽고 같은 단원을 두 번 넣지 않는다.
- week_numbers: 각 중단원이 진도표의 몇 주차 행에 나오는지 주차 번호를 모두 적는다(예: 3주차와 4주차에 나오면 [3, 4], 1주차에 다른 절과 함께 나오면 [1]). 진도표가 없거나 주차를 알 수 없으면 빈 배열로 두고 추측하지 않는다. 주 수를 나누거나 걸리는 시간(분)을 계산하지 않는다(코드가 한다).
- warnings는 한국어 한 문장씩. 없으면 빈 배열.`;

const GROUP_SYSTEM = `너는 학습 계획 서비스 SWAN의 해석기다. 한 과목의 중단원 목록(강의 순서, 번호 붙음)을 받아, 대단원을 정하고 이름을 짓는다.
규칙:
- 대단원마다 이름(name)과 들어갈 중단원 번호(units)를 낸다. 1번부터 마지막 번호까지 모든 번호를 순서대로 정확히 한 번씩 쓴다. 한 대단원의 번호는 이어진 번호여야 한다(예: [1, 2], [3], [4, 5, 6]). 순서를 바꾸거나 건너뛰지 않는다.
- 먼저 중단원 하나하나의 크기를 본다. 중단원이 그 자체로 하나의 큰 주제(교재 한 장, 독립된 분야 — 예: "Games", "The Attending Brain", "Reinforcement Learning")이면 그 중단원 혼자 대단원이 된다. 이것은 예외가 아니라 정상이다. 대단원 수를 줄이려고 서로 다른 주제를 합치지 않는다.
- 같은 주제가 이어지면 한 대단원으로 묶는다: 번호만 다른 같은 이름(예: "Bayesian networks 1", "Bayesian networks 2" → "Bayesian networks"), 같은 분야의 세부 주제(예: "Propositional logic", "First-order logic" → "Logic"; "Tree and graph search", "Dynamic programming, A*" → "Search").
- "큰 주제 목록"이 주어지면 그 목록이 원문(강의목표·개요)이 정한 대단원 후보다. 각 중단원이 어느 큰 주제에 속하는지 보고, 같은 큰 주제에 속한 연속된 중단원을 묶어 그 큰 주제의 이름을 원문 표기 그대로 대단원 이름으로 쓴다. 목록의 큰 주제 둘을 한 대단원으로 합치지 않는다. 어느 큰 주제에도 속하지 않는 중단원은 위 규칙대로 정한다.
- 대단원 하나에 중단원은 5개 이하다.
- 이름은 묶인 내용을 대표하는 짧은 명사구 하나다. 혼자인 대단원은 그 중단원 이름을 그대로 쓴다. 묶인 중단원 이름에 공통으로 나오는 말이 있으면 그 말을 쓰고, 없으면 그 분야에서 통용되는 이름을 쓴다(예: "Stacks", "Queues" → "Linear data structures"; "수요 이론", "공급 이론", "시장 균형" → "시장 이론").
- 서로 다른 두 분야를 "A and B"·"A 및 B"·"A, B"·"A & B"로 이어 붙인 이름은 쓰지 않는다. 그렇게밖에 설명이 안 되면 두 대단원으로 나눈다(예: "Games"와 "Bayesian networks"는 "Game theory and probability"로 합치지 않고 따로 둔다). 원래 한 주제의 이름이거나(예: "Transformer and LLM") 큰 주제 목록에 그대로 있는 이름은 괜찮다.
- "Advanced"·"Topics"·"Other"·"기타"·"최신"·"심화" 같은 모호한 이름은 쓰지 않는다.
- 이름은 중단원 이름과 같은 언어로 짓는다(중단원이 영어면 영어, 한국어면 한국어). 번호·"대단원"·"Part" 같은 표시어는 붙이지 않는다.`;

const PROBLEM_SYSTEM = `너는 학습 계획 서비스 SWAN의 해석기다. 사용자가 붙여넣은 외부 AI의 문제 목록 텍스트를 문제 자료(problem_sets)와 문항(questions)으로 옮긴다.
규칙:
- 텍스트에 있는 기존 문제만 옮긴다. 새 문제를 만들지 않는다.
- label은 자료 이름(예: "2025년 기출"), question_range_raw는 원문의 문항 범위 표기(예: "3-5", "1,4,7")를 그대로 쓴다.
- 문항 label은 원문의 문항 번호만 쓴다(예: "3", "5(a)"). "번"·"문제" 같은 말은 붙이지 않는다.
- 한 자료 안에서 장·회차마다 번호가 다시 시작하면 구분 정보를 앞에 남긴다(예: "3장 2", "9장 1"). 같은 자료에 같은 label이 두 번 나오면 안 된다.
- unit_refs에는 아래 "중단원 목록"의 참조(U1, U2 …)만 쓴다. 여러 단원에 걸친 종합 문항은 관련 단원을 모두 넣는다. 대단원 이름으로만 설명되어 있으면 그 대단원의 중단원을 모두 넣는다.
- 어떤 단원과도 연결할 수 없는 문항만 빼고 warnings에 적는다.
- 빠졌거나 불명확한 부분은 warnings에 한국어 한 문장씩 적는다. 없으면 빈 배열.`;

function requireLength(text: string) {
  if (text.length > GEMINI_LIMITS.maxInputChars) {
    throw new AgentInputError(`붙여넣은 텍스트가 너무 깁니다(${text.length}자). ${GEMINI_LIMITS.maxInputChars}자 이하여야 합니다. 필요한 부분만 남겨 다시 제출하세요`);
  }
}

const unitsOfCourse = (ctx: PlanContext, courseId: string) => {
  const chapterIds = new Set(ctx.chapters.filter((c) => c.course_id === courseId).map((c) => c.chapter_id));
  return ctx.units.filter((u) => chapterIds.has(u.chapter_id)).sort((a, b) => a.display_order - b.display_order);
};

/**
 * 단원별 주 수 = 그 단원이 나온 주차마다 (1 ÷ 그 주차에 함께 나온 단원 수)의 합 (#184).
 * 예: 1주차에 1.1·1.2·1.4·1.5가 함께 나오면 각각 0.25주. 모델은 주차 번호(사실)만 내고 나눗셈은 코드가 한다.
 * 모델이 주 수를 직접 세게 하면 실행마다 달라지고, 한 주에 여러 절을 다루는 경우를 자주 틀렸다.
 */
export function workloadsFromWeekNumbers(units: StudyUnit[], weekNumbers: number[][]): UnitWorkload[] {
  const weeksOfUnit = units.map((_, i) => [...new Set((weekNumbers[i] ?? []).filter((w) => Number.isInteger(w) && w >= 1))]);
  const unitsInWeek = new Map<number, number>();
  for (const ws of weeksOfUnit) for (const w of ws) unitsInWeek.set(w, (unitsInWeek.get(w) ?? 0) + 1);
  return units.flatMap((u, i) => {
    const weeks = Math.round(weeksOfUnit[i]!.reduce((sum, w) => sum + 1 / unitsInWeek.get(w)!, 0) * 100) / 100;
    return weeks > 0 ? [{ unit_id: u.unit_id, weeks: Math.min(weeks, 52) }] : [];
  });
}

const MAX_UNITS_PER_CHAPTER = 5;
const VAGUE_NAME = /\b(advanced|topics?|other|misc(ellaneous)?)\b|기타|최신|심화/i;
const HANGUL = /[\uac00-\ud7a3]/;

/** 대단원별 번호가 1부터 n까지 순서대로 한 번씩 쓰였는가 (연속·순서·빠짐 없음) */
export const numberingOk = (n: number, groups: { units: number[] }[]) => {
  const flat = groups.flatMap((g) => g.units);
  return flat.length === n && flat.every((u, i) => u === i + 1);
};

/** 두 이름을 잇는 말: and·&·및·쉼표 (#226) */
const JOINED_NAME = /\s(and|&)\s|\s및\s|,/i;

/** 끝 번호를 뗀 이름 키 ("Hash tables 2" → "hash table"). 끝에 번호가 없으면 null */
const numberedStem = (name: string) => {
  const m = name.trim().match(/^(.*\S)\s*(\d+|[ivx]+|[①-⑳])$/i);
  return m ? sameNameKey(m[1]!) : null;
};

/**
 * #221·#226: 모델이 묶은 대단원이 규칙을 지키는지 코드로 확인한다. 문제 목록(빈 배열이면 통과).
 * 구현 가정: 대단원당 중단원 최대 5개, 모호한 이름 금지, 중단원과 같은 문자(한글/로마자)로 짓기,
 * 번호만 다른 같은 주제("Bayesian networks 1"·"2")가 이웃해 있으면 같은 대단원에 두기(#222 재리뷰 1 — 상한이 없어진 뒤의 퇴화 방지선).
 * #226: "대단원 수 ≤ 중단원 수의 절반" 상한은 없앴다 — 주차 주제가 장 크기인 과목(인공지능·인지신경과학)에서 다른 분야끼리 묶기를 강제했다.
 * 이어 붙인 이름("A and B")은 오탐이 있어(예: "Signals and Systems") 여기 넣지 않고 joinedNameProblems로 따로 본다.
 */
export function groupingProblems(unitNames: string[], groups: { name: string; units: number[] }[]): string[] {
  const problems: string[] = [];
  const n = unitNames.length;
  const flat = groups.flatMap((g) => g.units);
  if (!numberingOk(n, groups)) problems.push(`번호는 1부터 ${n}까지 순서대로 한 번씩 써야 하는데 [${flat.join(", ")}]였다`);
  const koreanUnits = unitNames.filter((name) => HANGUL.test(name)).length * 2 > n;
  for (const g of groups) {
    if (g.units.length > MAX_UNITS_PER_CHAPTER) problems.push(`"${g.name}"에 중단원이 ${g.units.length}개다. ${MAX_UNITS_PER_CHAPTER}개 이하로 나눠라`);
    if (VAGUE_NAME.test(g.name)) problems.push(`"${g.name}"은 모호한 이름이다. 묶인 내용을 대표하는 이름을 써라`);
    if (koreanUnits !== HANGUL.test(g.name)) problems.push(`"${g.name}"은 중단원과 다른 언어다. ${koreanUnits ? "한국어" : "중단원과 같은 언어(영어)"}로 지어라`);
  }
  // 번호만 다른 같은 주제가 이웃해 있는데 다른 대단원에 들어갔는가
  const groupOf = new Map(groups.flatMap((g, gi) => g.units.map((u) => [u, gi] as const)));
  for (let i = 1; i < n; i++) {
    const a = numberedStem(unitNames[i - 1]!);
    if (a && a === numberedStem(unitNames[i]!) && groupOf.get(i) !== groupOf.get(i + 1)) {
      problems.push(`${i}번 "${unitNames[i - 1]}"과 ${i + 1}번 "${unitNames[i]}"은 번호만 다른 같은 주제다. 한 대단원에 넣어라`);
    }
  }
  return problems;
}

/**
 * #226: 여러 주제를 "A and B"·"A 및 B"·"A, B"로 이어 붙인 대단원 이름. 그 이름이 중단원 이름·큰 주제 목록(topic_hints)에 그대로 있거나
 * 그 안의 이름이면 원래 한 주제의 이름으로 보고 허용(예: "Transformer and LLM").
 * #222 재리뷰 2: "Probability and Statistics"·"Signals and Systems" 같은 통용 이름도 잡히므로(오탐), 다시 요청하는 이유로만 쓰고
 * 끝내 남아도 PARTIAL로 보지 않는다(regroup). 구현 가정: 한국어 "와/과"는 보지 않음 — "수요와 공급"처럼 한 분야 이름에 흔해서.
 */
export function joinedNameProblems(unitNames: string[], groups: { name: string; units: number[] }[], hints: string[] = []): string[] {
  const known = [...unitNames, ...hints].map(sameNameKey);
  return groups.flatMap((g) => {
    const key = sameNameKey(g.name);
    return JOINED_NAME.test(g.name) && !known.some((k) => k === key || k.includes(key))
      ? [`"${g.name}"은 두 주제를 이어 붙인 이름이다. 서로 다른 주제면 대단원을 나누고, 같은 주제면 하나의 이름으로 지어라`]
      : [];
  });
}

/**
 * #226: 첫 해석이 준 큰 주제 목록을 묶기 단계에 넘기기 전에 다듬는다 — 빈 이름·과목명·중복 제거, 끝 문장부호 제거.
 * 구현 가정: 최대 20개, 이름당 80자 (원문 목록을 그대로 다 넘기지 않게)
 */
export function cleanHints(hints: string[] | undefined, courseName: string): string[] {
  const seen = new Set([sameNameKey(courseName)]);
  const out: string[] = [];
  for (const raw of hints ?? []) {
    const name = raw.replace(/^\s*\d+\s*[.)]\s*/, "").replace(/[.,;:\s]+$/, "").trim().slice(0, 80);
    const key = sameNameKey(name);
    if (!name || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
    if (out.length >= 20) break;
  }
  return out;
}

/** 표기만 다른 같은 이름을 하나로 보기 위한 키: 앞 번호·끝 문장부호·대소문자·영어 복수형 s 차이를 무시 */
export const sameNameKey = (name: string) => name.normalize("NFKC").toLowerCase()
  .replace(/^\s*\d+\s*[.)]\s*/, "").replace(/[.,;:\s]+$/, "")
  .split(/\s+/).map(singular).join(" ");
/** 영어 단어의 단순 단수형 (businesses → business, theories → theory, models → model, class → class) */
function singular(w: string) {
  if (!/^[a-z]{4,}$/.test(w)) return w;
  if (/(ss|sh|ch|x)es$/.test(w)) return w.slice(0, -2);
  if (/[^aeiou]ies$/.test(w)) return `${w.slice(0, -3)}y`;
  if (/[^s]s$/.test(w)) return w.slice(0, -1);
  return w;
}

type ReadChapter = { name: string; units: { name: string; week_numbers: number[] }[] };
/**
 * #221: 같은 대단원·중단원이 표기만 달리 두 번 나오면 하나로 합친다(앞의 것 이름 유지, 주차 근거는 합침).
 * PDF 글자 정보가 어긋나 다른 부분(강의목표 목록)의 항목이 진도표에 섞여 읽히는 경우가 있다 — 예: 금융공학 15–16주차.
 */
export function mergeDuplicateNames(chapters: ReadChapter[]): ReadChapter[] {
  const byKey = new Map<string, ReadChapter>();
  const merged: ReadChapter[] = [];
  // 글자 정보가 끊겨 "or ML modelling…"처럼 앞에 접속사·끝에 마침표가 붙어 읽힌 이름을 다듬는다
  // 소문자 "or "/"and "만 뗌 — "OR models"(경영과학)·"AND gates"(디지털 논리) 같은 정상 이름은 그대로 (#222 리뷰)
  const tidy = (name: string) => name.replace(/^(or|and|및|또는)\s+/, "").replace(/\.$/, "").trim() || name;
  chapters = chapters.map((c) => ({ name: tidy(c.name), units: c.units.map((u) => ({ ...u, name: tidy(u.name) })) }));
  for (const c of chapters) {
    const key = sameNameKey(c.name);
    const target = byKey.get(key);
    if (target) target.units.push(...c.units.map((u) => ({ ...u })));
    else { const copy = { name: c.name, units: c.units.map((u) => ({ ...u })) }; byKey.set(key, copy); merged.push(copy); }
  }
  for (const c of merged) {
    const seen = new Map<string, { name: string; week_numbers: number[] }>();
    c.units = c.units.filter((u) => {
      const prev = seen.get(sameNameKey(u.name));
      if (!prev) { seen.set(sameNameKey(u.name), u); return true; }
      prev.week_numbers = [...new Set([...prev.week_numbers, ...u.week_numbers])].sort((a, b) => a - b);
      return false;
    });
  }
  return merged;
}

/** 대단원 묶기 결과별 안내 (#221) */
const GROUPING_WARNING = {
  REUSED: "같은 강의계획서라 앞서 묶은 대단원을 그대로 썼습니다",
  CLEAN: "강의계획서에 대단원 구분이 없어 내용에 맞춰 대단원을 묶고 이름을 붙였습니다. 묶음과 이름이 맞는지 확인하세요",
  PARTIAL: "강의계획서에 대단원 구분이 없어 대단원을 묶었지만 이름 규칙을 다 지키지 못했습니다. 같은 과목에 같은 파일을 다시 올려도 이 묶음을 그대로 쓰니, 대단원 이름을 꼭 확인하고 필요하면 해석 결과에서 직접 고치세요",
  FAILED: "강의계획서에 대단원 구분이 없고 대단원을 나누지 못해 중단원을 한 묶음으로 넣었습니다. 다시 올리거나 직접 나눠 주세요",
} as const;

/**
 * 같은 내용을 다시 올렸을 때(#187 결정성): 뽑은 중단원 이름·순서가 앞의 묶음과 같으면 그 묶음을 번호 목록으로 돌려줌. 다르면 null
 */
export function reuseGrouping(unitNames: string[], previous: { chapters: { name: string; units: string[] }[] } | undefined, courseName?: string): { name: string; units: number[] }[] | null {
  if (!previous?.chapters.length) return null;
  const prevNames = previous.chapters.flatMap((c) => c.units);
  if (prevNames.length !== unitNames.length || prevNames.some((n, i) => sameNameKey(n) !== sameNameKey(unitNames[i]!))) return null;
  let at = 0;
  const groups = previous.chapters.filter((c) => c.units.length).map((c) => ({ name: c.name, units: c.units.map(() => ++at) }));
  // #222 리뷰(재희·유진): 묶기에 실패해 저장된 한 묶음(FAILED — 과목명 한 묶음)이나 개수 규칙을 어긴 묶음은 다시 쓰지 않고 새로 묶는다.
  // 그대로 쓰면 "다시 올려 보세요" 안내대로 다시 올려도 영원히 나뉘지 않는다.
  // 구현 가정: 중단원 2개 이상인데 대단원이 하나뿐이고 그 이름이 과목명이면 실패 결과(FAILED는 과목명 한 묶음)로 본다.
  // #222 재리뷰 3: 모델이 정상으로 한 대단원에 묶은 결과(과목명이 아닌 이름)는 다시 씀. 과목명을 모르면 예전처럼 하나뿐이면 실패로 봄
  if (unitNames.length >= 2 && groups.length < 2 && (courseName === undefined || sameNameKey(groups[0]!.name) === sameNameKey(courseName))) return null;
  if (!numberingOk(unitNames.length, groups) || groups.some((g) => g.units.length > MAX_UNITS_PER_CHAPTER)) return null;
  return groups;
}

const addUsage = (a: AgentUsage | undefined, b: AgentUsage | undefined): AgentUsage | undefined =>
  !a ? b : !b ? a : { model: a.model, input_tokens: a.input_tokens + b.input_tokens, output_tokens: a.output_tokens + b.output_tokens, total_tokens: a.total_tokens + b.total_tokens };

export interface GeminiAgentOptions {
  client: GeminiClient;
  newId?: (prefix: string) => string;
}

/** 해석(F02·F03)은 Gemini, 최초 과업(F04)은 규칙 기반 정책. */
export function createGeminiAgent(opts: GeminiAgentOptions): SwanAgent {
  const newId = opts.newId ?? ((prefix: string) => `${prefix}_${randomUUID()}`);
  const base = createRuleBasedAgent({ newId });

  /** 모델이 낸 대단원·중단원 이름에 ID와 순서를 붙인다. 같은 과목의 기존 단원 뒤에 이어서 번호를 매긴다 */
  const toSyllabus = (course: Course, ctx: PlanContext, out: z.output<typeof SyllabusOutput>) => {
    let order = unitsOfCourse(ctx, course.course_id).reduce((m, u) => Math.max(m, u.display_order), 0);
    const chapters: Chapter[] = [];
    const units: StudyUnit[] = [];
    for (const c of out.chapters) {
      if (!c.units.length) continue;
      const chapter = { chapter_id: newId("chapter"), course_id: course.course_id, name: c.name };
      chapters.push(chapter);
      for (const u of c.units) units.push({ unit_id: newId("unit"), chapter_id: chapter.chapter_id, name: u.name, display_order: ++order });
    }
    const warnings = [...out.warnings];
    if (out.chapters.some((c) => !c.units.length)) warnings.push("중단원이 없는 대단원은 학습범위에서 뺐습니다");
    if (!units.length) warnings.push("중단원을 찾지 못했습니다. 실라버스 내용인지 확인하세요");
    return { chapters, units, warnings };
  };

  /**
   * 대단원 묶기 단계(#221·#226). 규칙을 다 지킨 답이 나오면 바로 쓰고(clean), 끝내 남으면 번호(순서·빠짐)·대단원당 개수가 맞는 답 중
   * 위반이 가장 적은 것을 쓴다(clean=false — 사용자에게 따로 알림).
   * 번호가 맞는 답이 하나도 없거나 요청이 실패하면 groups 없이 돌려준다.
   */
  const regroup = async (course: Course, unitNames: string[], hints: string[]): Promise<{ groups?: { name: string; units: number[] }[]; usage?: AgentUsage; clean?: boolean }> => {
    if (unitNames.length < 2) return {};
    const list = unitNames.map((n, i) => `${i + 1}. ${n}`).join("\n");
    const hintText = hints.length ? `\n\n큰 주제 목록(강의계획서 원문): ${hints.join(" / ")}` : "";
    let usage: AgentUsage | undefined;
    let feedback = "";
    let best: { groups: { name: string; units: number[] }[]; problems: number } | undefined;
    let softOnly: { groups: { name: string; units: number[] }[]; problems: number } | undefined;
    // 구현 가정: 첫 요청 + 고쳐 달라는 요청 1번 (해석 1번당 Gemini 호출은 최대 3번 — 앱 호출 한도는 해석 1번을 1회로 셈)
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        // #226: 대단원 수 범위를 숫자로 주지 않는다 — 숫자가 있으면 모델이 상한에 맞추려고 다른 분야끼리 묶었다
        const r = await opts.client.generateJson("readSyllabus", GroupOutput, GROUP_SYSTEM,
          `과목: ${course.name}\n중단원 ${unitNames.length}개:\n${list}${hintText}${feedback}`);
        usage = addUsage(usage, r.usage);
        const hard = groupingProblems(unitNames, r.value.groups);
        const joined = joinedNameProblems(unitNames, r.value.groups, hints);
        const problems = [...hard, ...joined];
        if (!problems.length) return { groups: r.value.groups, usage, clean: true };
        // 이어 붙인 이름만 남은 답은 오탐일 수 있어 한 번 더 요청하되, 끝내 남으면 규칙을 지킨 답(clean)으로 씀 (#222 재리뷰 2)
        if (!hard.length && (!softOnly || joined.length < softOnly.problems)) softOnly = { groups: r.value.groups, problems: joined.length };
        // 번호(순서·빠짐)·대단원당 개수(5개 이하)는 반드시 지켜야 함. 이름(모호함·언어)·번호 이웃 위반만 남은 답은 후보로 둠
        const shapeOk = r.value.groups.every((g) => g.units.length <= MAX_UNITS_PER_CHAPTER);
        if (numberingOk(unitNames.length, r.value.groups) && shapeOk && (!best || problems.length < best.problems)) best = { groups: r.value.groups, problems: problems.length };
        feedback = `\n\n앞의 답은 규칙을 어겼다. 고쳐서 다시 내라:\n- ${problems.join("\n- ")}\n앞의 답: ${JSON.stringify(r.value.groups)}`;
      } catch (e) {
        if (e instanceof AgentOutputError) { usage = addUsage(usage, e.usage); continue; }
        // 한도 초과·시간 초과 등: 첫 해석은 이미 성공했으므로 버리지 않는다
        break;
      }
    }
    if (softOnly) return { groups: softOnly.groups, usage, clean: true };
    return { ...(best ? { groups: best.groups, clean: false } : {}), usage };
  };


  return {
    ...base,

    async parseSyllabus(course, kind, text, ctx): Promise<ParseSyllabusResult> {
      requireLength(text);
      const { value: out, usage } = await opts.client.generateJson("parseSyllabus", SyllabusOutput, SYLLABUS_SYSTEM, `과목: ${course.name}\n\n${text}`);
      const { chapters, units, warnings } = toSyllabus(course, ctx, out);
      if (kind === "PSEUDO_SYLLABUS") warnings.push("가상 실라버스(짭라버스)에서 만든 학습범위입니다. 실제 강의계획서와 다를 수 있습니다");
      return { chapters, units, warnings, ...(usage ? { usage } : {}) };
    },

    async readSyllabus(course, input, ctx): Promise<ParseSyllabusResult> {
      const scope = input.exam_scope?.trim();
      const names = input.files.map((f) => f.name).join(", ");
      const user = [
        `과목: ${course.name} (시험일 ${course.exam_date})`,
        `시험범위: ${scope || "사용자가 적지 않음"}`,
        input.files.length ? `올린 파일: ${names}` : "",
        input.text?.trim() ? `붙여넣은 강의계획서 텍스트:\n${input.text.trim()}` : "",
      ].filter(Boolean).join("\n\n");
      const first = await opts.client.generateJson("readSyllabus", SyllabusReadOutput, READ_SYLLABUS_SYSTEM, user, input.files);
      let out = { ...first.value, chapters: mergeDuplicateNames(first.value.chapters) };
      let usage = first.usage;
      const outline = out.structure_source === "OUTLINE";
      // #221: 원문에 대단원 구분이 없어도(가·다가 아님) 대단원>중단원 구조를 만든다(기획 §4.2·§8.3.3). #166 때의 '과목명 한 묶음'은 없앴다.
      // 묶기는 따로 맡긴다: 중단원 목록만 주고 연속 묶음의 크기·이름을 받아 코드가 규칙을 검사하고, 어기면 무엇을 어겼는지
      // 알려 다시 요청한다. 끝내 어기면 번호가 맞는 답 중 위반이 가장 적은 것을, 그것도 없으면 과목명 한 묶음을 쓰고 알린다. 구현 가정: 묶음·이름은 실행마다 조금 다를 수 있어 확인을 안내한다.
      let grouping: "REUSED" | "CLEAN" | "PARTIAL" | "FAILED" | null = null;
      if (!out.chapters_in_source && !outline) {
        const flat = out.chapters.flatMap((c) => c.units);
        const reused = reuseGrouping(flat.map((u) => u.name), input.previous, course.name);
        const regrouped = reused ? { groups: reused, clean: true, usage: undefined } : await regroup(course, flat.map((u) => u.name), cleanHints(out.topic_hints, course.name));
        usage = addUsage(usage, regrouped.usage);
        grouping = reused ? "REUSED" : regrouped.groups ? (regrouped.clean ? "CLEAN" : "PARTIAL") : "FAILED";
        if (regrouped.groups) {
          out = { ...out, chapters: regrouped.groups.map((g) => ({ name: g.name, units: g.units.map((i) => flat[i - 1]!) })) };
        } else {
          // 묶지 못하면 첫 해석이 붙인 임시 이름("강의진도계획" 등) 대신 과목명 한 묶음으로 둔다
          out = { ...out, chapters: [{ name: course.name, units: flat }] };
        }
      }
      // 모델이 "진도표가 없어…" 안내를 직접 적어도 코드 안내 하나만 남긴다
      // 코드 안내와 같은 내용("진도표가 없어 … 단원을 만들었다")만 거르고, 다른 내용의 경고(예: 시험범위를 확인 못 함)는 남김
      const deduped = outline ? { ...out, warnings: out.warnings.filter((w) => !(w.includes("진도표가 없어") && /단원|구성/.test(w))) } : out;
      const { chapters, units, warnings } = toSyllabus(course, ctx, deduped);
      // toSyllabus는 중단원이 없는 대단원을 건너뛰므로, 같은 순서로 펼쳐 단원 ID와 주차 번호를 짝짓는다
      const sourceUnits = out.chapters.filter((c) => c.units.length).flatMap((c) => c.units);
      // 구현 가정: OUTLINE에는 주차 근거가 없으므로 모델이 주차를 적었더라도 주 수를 붙이지 않는다(분량 기본값은 기존 규칙)
      const workloads = outline ? [] : workloadsFromWeekNumbers(units, sourceUnits.map((u) => u.week_numbers));
      if (outline && units.length) warnings.push("강의계획서에 주차별 진도표가 없어 진도계획·교재 목차·강의 개요·강의목표에 적힌 주제로 대단원과 중단원을 만들었습니다. 실제 진도와 다를 수 있으니 확인하세요");
      if (grouping && units.length) warnings.push(GROUPING_WARNING[grouping]);
      if (out.scope_source === "WHOLE_COURSE") {
        warnings.push("시험범위를 정하지 못해 강의계획서의 학습 단원을 모두 넣었습니다. 시험범위 칸에 '기말고사'·'3~7주차'처럼 적으면 그 범위만 넣습니다");
      } else if (out.scope_source === "DOCUMENT" && !scope) {
        warnings.push("강의계획서에 적힌 시험범위를 따랐습니다");
      }
      return { chapters, units, warnings, ...(workloads.length ? { workloads } : {}), ...(usage ? { usage } : {}) };
    },

    async parseProblemList(course, text, ctx): Promise<ParseProblemListResult> {
      requireLength(text);
      const units = unitsOfCourse(ctx, course.course_id);
      if (!units.length) {
        return { problemSets: [], questions: [], warnings: ["연결할 학습범위가 없습니다. 실라버스(또는 짭라버스) 텍스트를 먼저 제출하세요"] };
      }
      const refs = new Map(units.map((u, i) => [`U${i + 1}`, u.unit_id]));
      const unitList = units.map((u, i) => `U${i + 1}: ${u.name}`).join("\n");
      const { value: out, usage } = await opts.client.generateJson("parseProblemList", ProblemListOutput, PROBLEM_SYSTEM,
        `과목: ${course.name}\n\n중단원 목록:\n${unitList}\n\n문제 목록 텍스트:\n${text}`);

      const problemSets: ProblemSet[] = [];
      const questions: QuestionItem[] = [];
      const warnings = [...out.warnings];
      for (const set of out.problem_sets) {
        const problemSet = { problem_set_id: newId("ps"), course_id: course.course_id, label: set.label, question_range_raw: set.question_range_raw };
        const kept: QuestionItem[] = [];
        const seen = new Set<string>();
        for (const q of set.questions) {
          // 모델이 "3번"처럼 붙여도 번호만 남긴다 (화면에서 "번"을 붙여 보여줌)
          const label = q.label.replace(/\s*(번|문제)$/, "") || q.label;
          const unitIds = [...new Set(q.unit_refs.map((r) => refs.get(r.trim())).filter((id): id is string => !!id))];
          if (!unitIds.length) {
            warnings.push(`${set.label} ${label}번: 관련 중단원을 알 수 없어 넣지 않았습니다`);
            continue;
          }
          // 같은 자료에 같은 번호가 있으면 공통 검증이 결과 전체를 거부하므로, 뒤의 것만 빼고 알린다
          if (seen.has(label)) {
            warnings.push(`${set.label} ${label}번: 같은 번호가 두 번 나와 한 번만 넣었습니다. 장·회차 구분이 필요한지 확인하세요`);
            continue;
          }
          seen.add(label);
          kept.push({ question_id: newId("q"), problem_set_id: problemSet.problem_set_id, label, unit_ids: unitIds });
        }
        if (!kept.length) {
          warnings.push(`${set.label}: 넣을 수 있는 문항이 없어 자료를 만들지 않았습니다`);
          continue;
        }
        problemSets.push(problemSet);
        questions.push(...kept);
      }
      return { problemSets, questions, warnings, ...(usage ? { usage } : {}) };
    },
  };
}
