/**
 * 서비스 에이전트(LLM) 호출 보호 (#85, 백엔드): 사용자당 호출 상한 + 호출 로그.
 *
 * - 상한: 최근 1시간에 시작한 LLM 호출(진행 중 포함)이 perHour 이상이면 에이전트를 부르지 않고 429 RATE_LIMITED.
 *   LLM을 부르기 **전에** DB(agent_call)에 진행 중 행을 남기고(repo.reserveAgentCall — 사용자별 advisory 잠금 안에서
 *   확인과 INSERT를 함께 해 동시 요청이 함께 통과하지 못함), 끝나면 결과를 채움(finishAgentCall).
 *   서버리스 인스턴스가 여럿이어도 같이 세고, maxDuration에 걸려 강제 종료된 호출도 진행 중 행으로 남아 셈.
 * - 세는 것은 실제 LLM 호출뿐(llmSteps): Gemini일 때 학습 자료 해석 3단계. 최초 과업(buildInitialTasks)은 두 provider
 *   모두 규칙 기반이라 세지 않고, mock이면 아무것도 세지 않음(로그만). 모델 없이 끝난 성공(usage 없음 — 예: 학습범위가 없어
 *   parseProblemList가 바로 반환)과 입력 거부(AGENT_INPUT)는 끝난 뒤 counted=false로 바꿔 상한에서 뺌.
 * - 로그: 호출마다 서버 로그에 JSON 한 줄(단계·소요 시간·성공 여부·에러 종류·토큰 수). 원문 텍스트·파일·키는 남기지 않음.
 *   DB 행은 LLM 단계만 남김(비용 집계가 규칙 기반 호출로 섞이지 않게).
 *   토큰 수(#202)는 결과의 usage, 출력이 틀려 거부된 호출은 AgentOutputError.usage. 모델이 응답하지 않은 호출(연결 실패·시간 초과)은 null.
 *
 * 구현 가정(§11 LLM 운영 — 호출·비용 한도 미정): 사용자당 시간당 30회, 환경변수 AGENT_CALL_LIMIT_PER_HOUR로 바꿈(0이면 끔).
 * 구현 가정: 로그인 전이라 모든 방문자가 데모 사용자 한 명(repo.ts currentUserId)이므로 이 상한은 사실상 **서비스 전체** 상한.
 * 구현 가정: Gemini 응답에는 항상 usageMetadata가 있다고 보고, usage 없는 성공은 모델을 부르지 않은 것으로 봄.
 * 구현 가정: 기록 저장(예약 뒤 결과 쓰기)이 실패해도 요청은 실패시키지 않음(로그만 남김) — 그 행은 진행 중으로 남아 상한에 셈.
 *   예약 자체가 실패하면(DB 끊김) LLM을 부르지 않고 에러를 그대로 던짐 — 셀 수 없는 호출을 막기 위해.
 * 연결 실패·시간 초과(#202 AgentUnavailableError·AgentTimeoutError)는 http.ts가 502·504로 돌려주고, 여기서는 상한에 셈(모델 쪽 비용·부하).
 */
import { AgentInputError, AgentOutputError, type AgentUsage, type SwanAgent } from "@swan/agent";
import type { Repository } from "@swan/db";

/** 구현 가정: 사용자당 시간당 30회 (AGENT_CALL_LIMIT_PER_HOUR로 덮어씀) */
export const AGENT_CALL_LIMIT = Object.freeze({ perHour: 30 });
const HOUR_MS = 3_600_000;

/** 사용자당 호출 상한 초과 → 429 RATE_LIMITED (Retry-After: retryAfterSeconds) */
export class AgentRateLimitError extends Error {
  readonly code = "RATE_LIMITED";
  constructor(readonly retryAfterSeconds: number) {
    super(`요청이 너무 많습니다. ${Math.ceil(retryAfterSeconds / 60)}분 뒤에 다시 시도하세요`);
    this.name = "AgentRateLimitError";
  }
}

/** 감싸는 단계 (SwanAgent 메서드 이름) */
export const AGENT_STEPS = ["parseSyllabus", "readSyllabus", "parseProblemList", "buildInitialTasks"] as const;
export type AgentStep = (typeof AGENT_STEPS)[number];

/** 실제 LLM을 부르는 단계: Gemini는 학습 자료 해석(F02·F03)만, 최초 과업(F04)은 규칙 기반. 그 밖의 provider(mock)는 없음 */
export function llmStepsFor(env: Record<string, string | undefined> = process.env): AgentStep[] {
  // TODO(LLM 파트): 최초 과업(F04)이 LLM으로 바뀌면 buildInitialTasks를 더함
  return env["LLM_PROVIDER"] === "gemini" ? ["parseSyllabus", "readSyllabus", "parseProblemList"] : [];
}

/** AGENT_CALL_LIMIT_PER_HOUR (정수, 0이면 상한 끔). 없거나 잘못된 값이면 기본값 */
export function limitFromEnv(env: Record<string, string | undefined> = process.env): number {
  const raw = env["AGENT_CALL_LIMIT_PER_HOUR"]?.trim();
  if (raw && /^\d+$/.test(raw)) return Number(raw);
  if (raw) console.warn("[agent] AGENT_CALL_LIMIT_PER_HOUR 값이 정수가 아니라 기본값을 씁니다");
  return AGENT_CALL_LIMIT.perHour;
}

/**
 * 에러 종류 이름 (원문·메시지는 남기지 않음). 빌드에서 minify되면 클래스 이름이 바뀌므로 constructor.name은 쓰지 않고,
 * instanceof → 명시적으로 둔 code → name(직접 정한 값, 아니면 상속된 "Error"·"TypeError" 등) 순으로 봄
 */
export function errorCode(e: unknown): string {
  if (e instanceof AgentInputError) return "AGENT_INPUT";
  if (e instanceof AgentOutputError) return "AGENT_OUTPUT";
  const o = (e && typeof e === "object" ? e : {}) as { code?: unknown; name?: unknown };
  const safe = (v: unknown) => (typeof v === "string" && /^[A-Za-z0-9_.-]{1,100}$/.test(v) ? v : null);
  return safe(o.code) ?? safe(o.name) ?? "UNKNOWN";
}

export interface AgentGuardOptions {
  /** 시간당 상한 (기본 AGENT_CALL_LIMIT_PER_HOUR 또는 30, 0이면 상한 끔 — 기록은 남김) */
  perHour?: number;
  /** 실제 LLM을 부르는 단계 (기본 llmStepsFor(process.env)) */
  llmSteps?: readonly AgentStep[];
  /** 현재 시각 (테스트용) */
  now?: () => Date;
  /** 로그 출력 (테스트용, 기본 console.info) */
  log?: (line: string) => void;
}

type Recorder = Pick<Repository, "reserveAgentCall" | "finishAgentCall" | "countAgentCalls" | "oldestAgentCallAt">;

/** guardAgent가 돌려주는 에이전트: 원문 저장 같은 앞 작업 전에 상한만 미리 확인할 수 있음 */
export interface GuardedAgent extends SwanAgent {
  /**
   * step을 지금 부를 수 있는지 미리 확인 (잠금 없는 확인 — 실제 예약은 호출 때 다시 함).
   * 상한이면 AgentRateLimitError. LLM 단계가 아니면 그냥 통과
   */
  assertAvailable(step: AgentStep): Promise<void>;
}

/** 에이전트의 각 단계 호출을 예약(상한 확인) → 실행 → 로그·결과 기록으로 감쌈. 나머지 메서드는 그대로 */
export function guardAgent(agent: SwanAgent, repo: Recorder, userId: string, opts: AgentGuardOptions = {}): GuardedAgent {
  const perHour = opts.perHour ?? limitFromEnv();
  const llmSteps = new Set(opts.llmSteps ?? llmStepsFor());
  const now = opts.now ?? (() => new Date());
  const log = opts.log ?? ((line: string) => console.info(line));
  // 0이면 상한을 끄지만 기록은 남김 — 예약 한도를 사실상 무한으로
  const limit = perHour > 0 ? perHour : Number.MAX_SAFE_INTEGER;
  const retryAfter = (retryAt: Date) => Math.max(1, Math.ceil((retryAt.getTime() - now().getTime()) / 1000));

  const wrap = <A extends unknown[], R>(step: AgentStep, fn: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      const started = now();
      let callId: string | null = null;
      if (llmSteps.has(step)) {
        const res = await repo.reserveAgentCall(userId, {
          step,
          started_at: started.toISOString(),
          since: new Date(started.getTime() - HOUR_MS).toISOString(),
          limit,
        });
        if (!res.reserved) throw new AgentRateLimitError(retryAfter(new Date(res.retry_at)));
        callId = res.call_id;
      }
      let ok = false;
      let error: string | null = null;
      let usage: AgentUsage | null = null;
      try {
        const out = await fn(...args);
        ok = true;
        usage = (out as { usage?: AgentUsage } | undefined)?.usage ?? null;
        return out;
      } catch (e) {
        error = errorCode(e);
        if (e instanceof AgentOutputError) usage = e.usage ?? null;
        throw e;
      } finally {
        const duration_ms = Math.max(0, now().getTime() - started.getTime());
        // 모델을 부르지 않은 것으로 확인된 호출만 상한에서 뺌 (입력 거부, 모델 없이 끝난 성공)
        const counted = callId !== null && !(error === "AGENT_INPUT" || (ok && usage === null));
        log(JSON.stringify({ event: "agent_call", step, user_id: userId, duration_ms, ok, error, usage, counted }));
        if (callId) {
          await repo
            .finishAgentCall(userId, callId, { duration_ms, ok, error_code: error, counted, usage })
            .catch((e: unknown) => console.error("[agent] 호출 기록 저장 실패", errorCode(e)));
        }
      }
    };

  const guarded = { ...agent } as GuardedAgent;
  for (const step of AGENT_STEPS) {
    const fn = agent[step] as (...args: unknown[]) => Promise<unknown>;
    (guarded as unknown as Record<string, unknown>)[step] = wrap(step, fn.bind(agent));
  }
  guarded.assertAvailable = async (step) => {
    if (!llmSteps.has(step) || perHour <= 0) return;
    const started = now();
    const since = new Date(started.getTime() - HOUR_MS);
    const used = await repo.countAgentCalls(userId, since);
    if (used < perHour) return;
    // 예약(reserveAgentCall)과 같은 계산: 창 안의 가장 오래된 호출이 1시간을 벗어나면 한 건 자리가 남 (#234)
    const oldest = await repo.oldestAgentCallAt(userId, since);
    throw new AgentRateLimitError(retryAfter(new Date((oldest ?? started).getTime() + HOUR_MS)));
  };
  return guarded;
}
