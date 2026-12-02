/**
 * Google 로그인 (#261, OpenID Connect 웹 서버 흐름) + 서버 세션 (#87). 비밀번호는 받지도 저장하지도 않음.
 *
 * 흐름: POST /api/auth/google/start → 시도 쿠키(state·nonce·PKCE) + Google 주소 → Google 화면 → GET /api/auth/google/callback
 *   → code를 id_token으로 바꿔 확인 → 가입했던 사람이면 로그인, 처음이면 가입 코드·인원을 확인하고 계정 생성 → 세션 쿠키.
 * 범위는 openid email뿐 — 이 범위만 쓰면 Google 심사·인원 제한·경고 화면이 없음. 캘린더 권한은 연결할 때 따로 받음(google-calendar.ts).
 * 사람은 id_token의 sub로만 알아봄 (이메일은 바뀌거나 다른 사람에게 넘어갈 수 있음).
 *
 * 구현 가정: 세션 30일, 로그인 시도 10분.
 * 구현 가정: 처음 들어오는 사람은 가입 코드(SWAN_SIGNUP_CODE)가 필요. 운영에서 코드가 없거나 8자 미만이면 새 가입을 닫음.
 *   SWAN_SIGNUP_LIMIT(정수)만큼 차면 새 가입을 닫음 — 공개 게시판에 링크를 올려도 정한 인원까지만. 이미 가입한 사람은 언제나 로그인.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { AccountStore, GoogleIdentity, LoginUser } from "@swan/db";
import { z } from "zod";
import { LOGIN_ERROR_TEXT, type LoginErrorCode, safeNext, SESSION_COOKIE } from "@/lib/shared/auth-rules";
import { GOOGLE_AUTH_URL, GOOGLE_TOKEN_URL } from "./google-calendar";

type Env = Record<string, string | undefined>;

export const LOGIN_RULES = Object.freeze({ sessionDays: 30, attemptSeconds: 600, minSignupCode: 8 });
export const LOGIN_CALLBACK_PATH = "/api/auth/google/callback";
/** 로그인 시도 쿠키: 콜백이 같은 브라우저에서 시작한 시도인지 확인 */
export const ATTEMPT_COOKIE = "swan_login_attempt";

export class AuthError extends Error {
  constructor(
    readonly code: LoginErrorCode,
    readonly status: 400 | 403 | 502 | 503,
    message: string,
  ) {
    super(message);
  }
}

// ───────────── 설정 ─────────────

export interface LoginConfig {
  clientId: string;
  clientSecret: string;
  /** 운영: GOOGLE_REDIRECT_URI(캘린더 콜백)와 같은 출처. 개발에서는 null → 요청 출처 */
  origin: string | null;
}

/** 캘린더 연동과 같은 OAuth 클라이언트를 씀. 토큰 암호화 키(GOOGLE_TOKEN_KEY)가 없어도 로그인은 됨 */
export function loginConfig(env: Env = process.env): LoginConfig | null {
  const clientId = env["GOOGLE_CLIENT_ID"]?.trim();
  const clientSecret = env["GOOGLE_CLIENT_SECRET"]?.trim();
  const redirect = env["GOOGLE_REDIRECT_URI"]?.trim();
  if (!clientId || !clientSecret) return null;
  if (!redirect) return env["NODE_ENV"] === "production" ? null : { clientId, clientSecret, origin: null };
  return URL.canParse(redirect) ? { clientId, clientSecret, origin: new URL(redirect).origin } : null;
}

/** 새 가입 상태: 닫힘 / 코드 필요 / 코드 없이 열림(로컬 개발) */
export function signupMode(env: Env = process.env): "closed" | "code" | "open" {
  const code = env["SWAN_SIGNUP_CODE"]?.trim();
  if (env["NODE_ENV"] === "production") return code && code.length >= LOGIN_RULES.minSignupCode ? "code" : "closed";
  return code ? "code" : "open";
}

/** 가입 인원 상한. 안 정했으면 null(제한 없음), 잘못 적었으면 0(닫음 — 오타로 제한이 풀리지 않게) */
export function signupLimit(env: Env = process.env): number | null {
  const raw = env["SWAN_SIGNUP_LIMIT"]?.trim();
  if (!raw) return null;
  return /^\d{1,6}$/.test(raw) ? Number(raw) : 0;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest();
export const tokenHash = (token: string) => sha256(token).toString("hex");
const random = () => randomBytes(32).toString("base64url");

/** 새로 가입해도 되는지. 아니면 AuthError */
export function checkSignupCode(given: string, env: Env = process.env): void {
  const mode = signupMode(env);
  if (mode === "open") return;
  if (mode === "closed") throw new AuthError("SIGNUP_CLOSED", 403, "지금은 새 가입을 받지 않아요");
  if (!given) throw new AuthError("SIGNUP_REQUIRED", 403, "처음이면 가입 코드가 필요해요");
  // 길이가 달라도 같은 시간이 걸리게 해시끼리 비교
  if (!timingSafeEqual(sha256(given), sha256(env["SWAN_SIGNUP_CODE"]!.trim()))) throw new AuthError("SIGNUP_CODE", 403, LOGIN_ERROR_TEXT.SIGNUP_CODE);
}

// ───────────── 시작 ─────────────

export const StartBody = z.object({ next: z.string().max(2000).nullish(), code: z.string().trim().max(100).optional() }).strict();

const Attempt = z.object({ state: z.string().min(20), nonce: z.string().min(20), verifier: z.string().min(43), next: z.string(), code: z.string() });
export type Attempt = z.infer<typeof Attempt>;

export function startLogin(config: LoginConfig, origin: string, body: z.output<typeof StartBody>, env: Env = process.env): { url: string; cookie: string } {
  // 코드를 적었으면 Google에 다녀오기 전에 먼저 알려 줌 (처음인지 아닌지는 아직 모르므로 안 적은 것은 통과)
  if (body.code) checkSignupCode(body.code, env);
  const a: Attempt = { state: random(), nonce: random(), verifier: random(), next: safeNext(body.next), code: body.code ?? "" };
  const q = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: `${config.origin ?? origin}${LOGIN_CALLBACK_PATH}`,
    response_type: "code",
    scope: "openid email",
    state: a.state,
    nonce: a.nonce,
    code_challenge: sha256(a.verifier).toString("base64url"),
    code_challenge_method: "S256",
    // 공용 컴퓨터에서 앞사람 계정으로 바로 들어가지 않게 계정을 고르게 함
    prompt: "select_account",
  });
  return { url: `${GOOGLE_AUTH_URL}?${q}`, cookie: attemptCookie(Buffer.from(JSON.stringify(a)).toString("base64url"), env) };
}

const secure = (env: Env) => (env["NODE_ENV"] === "production" ? "; Secure" : "");
/** 값이 null이면 지우기 */
export const attemptCookie = (value: string | null, env: Env = process.env) =>
  `${ATTEMPT_COOKIE}=${value ?? ""}; Path=/api/auth/google; HttpOnly; SameSite=Lax; Max-Age=${value ? LOGIN_RULES.attemptSeconds : 0}${secure(env)}`;

export function readAttempt(cookie: string | null | undefined): Attempt | null {
  try {
    return Attempt.parse(JSON.parse(Buffer.from(cookie ?? "", "base64url").toString("utf8")));
  } catch {
    return null;
  }
}

// ───────────── 콜백 ─────────────

const IdToken = z.object({ iss: z.enum(["https://accounts.google.com", "accounts.google.com"]), aud: z.string(), exp: z.number(), nonce: z.string(), sub: z.string().min(1).max(255), email: z.string().min(3).max(320), email_verified: z.literal(true) });

/**
 * id_token 내용 확인. Google 토큰 엔드포인트에서 TLS로 직접 받은 것이라 서명 검증은 생략할 수 있음(OpenID Connect Core §3.1.3.7-6).
 * 우리 클라이언트 것인지(aud)·만료·이번 시도의 nonce·확인된 이메일인지 봄
 */
export function parseIdToken(idToken: string | undefined, clientId: string, nonce: string, now: Date): GoogleIdentity {
  const bad = () => new AuthError("GOOGLE_FAILED", 502, "Google 계정을 확인하지 못했어요. 다시 시도해 주세요");
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from((idToken ?? "").split(".")[1] ?? "", "base64url").toString("utf8"));
  } catch {
    throw bad();
  }
  const t = IdToken.safeParse(raw);
  if (!t.success || t.data.aud !== clientId || t.data.nonce !== nonce || t.data.exp * 1000 <= now.getTime()) throw bad();
  return { sub: t.data.sub, email: t.data.email.toLowerCase() };
}

export async function exchangeLoginCode(config: LoginConfig, origin: string, code: string, a: Attempt, now: Date, fetchImpl: typeof fetch = fetch): Promise<GoogleIdentity> {
  const failed = (detail: string) => {
    // 응답 본문·코드는 남기지 않고 오류 종류만
    console.error(`[login] Google 토큰 요청 실패 ${detail}`);
    return new AuthError("GOOGLE_FAILED", 502, "Google 로그인을 마치지 못했어요. 잠시 뒤 다시 시도해 주세요");
  };
  let res: Response;
  try {
    res = await fetchImpl(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: config.clientId, client_secret: config.clientSecret, redirect_uri: `${config.origin ?? origin}${LOGIN_CALLBACK_PATH}`, code_verifier: a.verifier }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw failed("network");
  }
  const data = (await res.json().catch(() => ({}))) as { id_token?: string; error?: string };
  if (!res.ok) throw failed(`${res.status} ${/^[a-z_]{1,40}$/.test(data.error ?? "") ? data.error : ""}`);
  return parseIdToken(data.id_token, config.clientId, a.nonce, now);
}

export interface LoginResult {
  user: LoginUser;
  token: string;
  expiresAt: Date;
}

/** 확인한 Google 계정으로 들어오기: 가입했던 사람은 바로, 처음이면 코드·인원 확인 뒤 계정을 만듦 */
export async function enter(store: AccountStore, g: GoogleIdentity, code: string, now: Date = new Date(), env: Env = process.env): Promise<LoginResult> {
  let user = await store.find(g);
  if (!user) {
    checkSignupCode(code, env);
    user = await store.create(g, signupLimit(env));
    if (!user) throw new AuthError("SIGNUP_FULL", 403, "정한 인원이 모두 차서 새 가입을 받지 않아요");
  }
  const token = random();
  const expiresAt = new Date(now.getTime() + LOGIN_RULES.sessionDays * 86_400_000);
  await store.startSession(user.user_id, tokenHash(token), now, expiresAt);
  return { user, token, expiresAt };
}

/** Set-Cookie 값. 운영은 Secure(HTTPS에서만). 토큰이 없으면 지우기 */
export function sessionCookie(token: string | null, expiresAt: Date | null, env: Env = process.env): string {
  return `${SESSION_COOKIE}=${token ?? ""}; Path=/; HttpOnly; SameSite=Lax; ${token && expiresAt ? `Expires=${expiresAt.toUTCString()}` : "Max-Age=0"}${secure(env)}`;
}
