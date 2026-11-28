/**
 * 서비스 에이전트(LLM) 호출 보호 (#85, 백엔드): 사용자당 호출 상한 + 호출 로그.
 *
 * - 상한: 최근 1시간에 시작한 호출이 AGENT_CALL_LIMIT.perHour 이상이면 에이전트를 부르지 않고 429 RATE_LIMITED.
 *   호출 기록은 DB(agent_call)에 남겨 서버리스 인스턴스가 여럿이어도 같이 셈.
 * - 로그: 호출마다 서버 로그에 JSON 한 줄(단계·소요 시간·성공 여부·에러 종류·토큰 수). 원문 텍스트·파일·키는 남기지 않음.
 *   토큰 수(#202)는 결과의 usage, 출력이 틀려 거부된 호출은 AgentOutputError.usage. 모델을 안 부른 호출(mock·규칙 기반·연결 실패)은 null.
 *
 * 구현 가정(§11 LLM 운영 — 호출·비용 한도 미정): 사용자당 시간당 30회. 입력 거부(AGENT_INPUT, LLM 호출 전 검증)는 세지 않음.
 *   동시에 온 요청은 확인과 기록 사이에 겹쳐 상한을 몇 건 넘을 수 있음(같은 사용자 요청 직렬화는 하지 않음).
 * 구현 가정: 기록 저장이 실패해도 요청은 실패시키지 않음(로그만 남김) — 학생의 계획 생성을 막지 않게.
 * 연결 실패·시간 초과(#202 AgentUnavailableError·AgentTimeoutError)는 http.ts가 502·504로 돌려주고, 여기서는 상한에 셈(모델 쪽 비용·부하).
 */
import { AgentInputError, AgentOutputError, AgentTimeoutError, AgentUnavailableError, type AgentUsage, type SwanAgent } from "@swan/agent";
import type { Repository } from "@swan/db";

export const AGENT_CALL_LIMIT = Object.freeze({ perHour: 30 });
const HOUR_MS = 3_600_000;
/** 상한에 세지 않는 에러 (LLM 호출 전에 입력을 거부) */
const NOT_COUNTED = ["AGENT_INPUT"];

/** 사용자당 호출 상한 초과 → 429 RATE_LIMITED (Retry-After: retryAfterSeconds) */
export class AgentRateLimitError extends Error {
  readonly code = "RATE_LIMITED";
  constructor(readonly retryAfterSeconds: number) {
    super(`요청이 너무 많습니다. ${Math.ceil(retryAfterSeconds / 60)}분 뒤에 다시 시도하세요`);
  }
}

/** LLM을 부를 수 있는 단계 (SwanAgent 메서드 이름) */
const STEPS = ["parseSyllabus", "readSyllabus", "parseProblemList", "buildInitialTasks"] as const;

/** 에러 종류 이름 (원문·메시지는 남기지 않음) */
function errorCode(e: unknown): string {
  if (e instanceof AgentInputError) return "AGENT_INPUT";
  if (e instanceof AgentOutputError) return "AGENT_OUTPUT";
  if (e instanceof AgentUnavailableError || e instanceof AgentTimeoutError) return e.code;
  return e instanceof Error ? e.constructor.name : "UNKNOWN";
}

export interface AgentGuardOptions {
  /** 시간당 상한 (테스트용, 기본 AGENT_CALL_LIMIT.perHour) */
  perHour?: number;
  /** 현재 시각 (테스트용) */
  now?: () => Date;
  /** 로그 출력 (테스트용, 기본 console.info) */
  log?: (line: string) => void;
}

type Recorder = Pick<Repository, "recordAgentCall" | "countAgentCalls">;

/** 에이전트의 LLM 단계 호출을 상한 확인 → 실행 → 로그·기록으로 감쌈. 나머지 메서드는 그대로 */
export function guardAgent(agent: SwanAgent, repo: Recorder, userId: string, opts: AgentGuardOptions = {}): SwanAgent {
  const perHour = opts.perHour ?? AGENT_CALL_LIMIT.perHour;
  const now = opts.now ?? (() => new Date());
  const log = opts.log ?? ((line: string) => console.info(line));

  const wrap = <A extends unknown[], R>(step: (typeof STEPS)[number], fn: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      const started = now();
      const used = await repo.countAgentCalls(userId, new Date(started.getTime() - HOUR_MS), NOT_COUNTED);
      // 구현 가정: 다시 시도할 시각은 정확한 창 계산 대신 보수적으로 1시간
      if (used >= perHour) throw new AgentRateLimitError(HOUR_MS / 1000);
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
        log(JSON.stringify({ event: "agent_call", step, user_id: userId, duration_ms, ok, error, usage }));
        await repo
          .recordAgentCall(userId, { step, started_at: started.toISOString(), duration_ms, ok, error_code: error, usage })
          .catch((e: unknown) => console.error("[agent] 호출 기록 저장 실패", errorCode(e)));
      }
    };

  const guarded: SwanAgent = { ...agent };
  for (const step of STEPS) {
    const fn = agent[step] as (...args: unknown[]) => Promise<unknown>;
    (guarded as unknown as Record<string, unknown>)[step] = wrap(step, fn.bind(agent));
  }
  return guarded;
}
