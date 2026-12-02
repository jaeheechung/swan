/**
 * API 공통: JSON 본문 검증, 에러 → HTTP 응답 변환
 *
 * 응답 에러 형태: { error: { code, message, issues? } }
 */
import { AgentInputError, AgentOutputError, AgentTimeoutError, AgentUnavailableError } from "@swan/agent";
import { InvalidProgressError } from "@swan/contracts";
import {
  ConflictError,
  CourseNotDeletableError,
  InvalidTimerTransitionError,
  LoginIdTakenError,
  NotFoundError,
  PlanValidationError,
  RequestIdReusedError,
  ReviewBlockError,
  ExamSetLockedError,
  ScopeNotDeletableError,
  SourceNotReplaceableError,
} from "@swan/db";
import { z } from "zod";
import { AgentRateLimitError } from "./agent-guard";
import { UnauthenticatedError } from "./auth";
import { isDbBusy, logServerError, newErrorRef } from "./error-log";
import { AuthError } from "./login";
import { EverytimeError } from "./everytime";
import { GoogleCalendarError } from "./google-calendar";
import { BadFixedEventIdError, CoreConflictStaleError, NotInConflictError } from "./planning";

export class BadRequestError extends Error {}

/** 요청 본문을 JSON으로 읽고 zod로 검증. 본문이 비어 있으면 {}로 취급 */
export async function readJson<S extends z.ZodType>(req: Request, schema: S): Promise<z.infer<S>> {
  const text = await req.text();
  let body: unknown = {};
  if (text.trim()) {
    try {
      body = JSON.parse(text);
    } catch {
      throw new BadRequestError("요청 본문이 올바른 JSON이 아닙니다");
    }
  }
  return schema.parse(body);
}

const fail = (status: number, code: string, message: string, issues?: unknown, headers?: HeadersInit) =>
  Response.json({ error: { code, message, ...(issues === undefined ? {} : { issues }) } }, { status, headers });

export function toErrorResponse(e: unknown): Response {
  if (e instanceof z.ZodError) {
    return fail(400, "VALIDATION", "입력값이 올바르지 않습니다", e.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  }
  if (e instanceof BadRequestError) return fail(400, "BAD_REQUEST", e.message);
  // 미로그인 (#87): 화면은 로그인으로 보냄(lib/client/api.ts)
  if (e instanceof UnauthenticatedError) return fail(401, e.code, e.message);
  if (e instanceof AuthError) return fail(e.status, e.code, e.message, undefined, e.retryAfterSeconds ? { "retry-after": String(e.retryAfterSeconds) } : undefined);
  if (e instanceof LoginIdTakenError) return fail(409, e.code, e.message);
  if (e instanceof AgentInputError) return fail(400, "AGENT_INPUT", e.message);
  if (e instanceof InvalidProgressError) return fail(400, "INVALID_PROGRESS", e.message);
  if (e instanceof NotFoundError) return fail(404, "NOT_FOUND", e.message);
  // ConflictError보다 먼저: 잠금 대기 초과(CONFLICT, 다시 시도)와 영구 거부를 화면이 구분하도록 code를 따로 씀
  if (e instanceof CourseNotDeletableError || e instanceof SourceNotReplaceableError || e instanceof ScopeNotDeletableError || e instanceof ExamSetLockedError) return fail(409, e.code, e.message);
  // 같은 request_id에 다른 내용(하루 정리 #88 등) → 새 ID로 보내야 함
  if (e instanceof RequestIdReusedError) return fail(409, e.code, e.message);
  // 하루 정리(#88): 어느 배정 때문에 전체가 거부됐는지 issues로 알림
  if (e instanceof ReviewBlockError) return fail(409, e.code, e.message, [{ block_id: e.blockId }]);
  // 핵심 충돌 선택(#101): 화면의 충돌이 지난 것(다시 조회) / 충돌한 두 과업이 아닌 과업을 고름
  if (e instanceof CoreConflictStaleError) return fail(409, e.code, e.message);
  if (e instanceof NotInConflictError) return fail(400, e.code, e.message);
  if (e instanceof BadFixedEventIdError) return fail(400, e.code, e.message);
  if (e instanceof ConflictError) return fail(409, "CONFLICT", e.message);
  if (e instanceof InvalidTimerTransitionError) return fail(409, "INVALID_TIMER_TRANSITION", e.message);
  if (e instanceof PlanValidationError) return fail(422, "PLAN_VALIDATION", "계획 데이터 검증에 실패했습니다", e.issues);
  if (e instanceof AgentOutputError) return fail(422, "AGENT_OUTPUT", "에이전트 출력 검증에 실패했습니다", e.issues);
  // 서비스 LLM 연결 실패·시간 초과(#85, #202): 잠시 뒤 같은 요청을 다시 보내면 됨. 원인 메시지(모델 응답 일부)는 내보내지 않음
  if (e instanceof AgentUnavailableError) return fail(502, e.code, "AI 서비스에 잠시 연결하지 못했습니다. 잠시 뒤 다시 시도하세요");
  if (e instanceof AgentTimeoutError) return fail(504, e.code, "AI 응답이 늦어 중단했습니다. 잠시 뒤 다시 시도하세요");
  // 사용자당 에이전트 호출 상한(#85) — Retry-After 뒤에 다시 시도
  if (e instanceof AgentRateLimitError) return fail(429, e.code, e.message, undefined, { "retry-after": String(e.retryAfterSeconds) });
  // 에브리타임 시간표(#209): URL·공개 여부는 400(학생이 고침), 에브리타임 응답 문제는 502(잠시 뒤 다시)
  if (e instanceof EverytimeError) return fail(e.status, `EVERYTIME_${e.code}`, e.message);
  // Google 캘린더(#210): 설정·연결 없음 409, 권한 만료 401(다시 연결), Google 응답 문제 502
  if (e instanceof GoogleCalendarError) return fail(e.status, `GOOGLE_${e.code}`, e.message);
  // 처리하지 못한 오류 (#239): 참조 번호를 응답에 담고, handler()가 같은 번호로 기록함
  const ref = newErrorRef();
  const res = isDbBusy(e)
    ? Response.json({ error: { code: "BUSY", message: `지금 요청이 몰려 처리하지 못했어요. 잠시 뒤 다시 시도해 주세요 (오류 번호 ${ref})`, ref } }, { status: 503, headers: { "retry-after": "5" } })
    : Response.json({ error: { code: "INTERNAL", message: `서버 오류가 발생했습니다. 계속되면 SWAN 팀에 오류 번호 ${ref}를 알려 주세요`, ref } }, { status: 500 });
  res.headers.set(ERROR_REF_HEADER, ref);
  return res;
}

/** 처리하지 못한 오류의 참조 번호를 담는 응답 헤더 */
export const ERROR_REF_HEADER = "x-swan-error-ref";

/** 라우트 핸들러를 감싸 에러를 공통 형식으로 돌려줍니다 */
export function handler<C>(fn: (req: Request, ctx: C) => Promise<Response>) {
  return async (req: Request, ctx: C): Promise<Response> => {
    try {
      return await fn(req, ctx);
    } catch (e) {
      const res = toErrorResponse(e);
      const ref = res.headers.get(ERROR_REF_HEADER);
      if (ref) await logServerError(req, e, ref, res.status);
      return res;
    }
  };
}

/** 경로 파라미터 ID 형식 */
export const PathId = z.string().min(1).max(200);
