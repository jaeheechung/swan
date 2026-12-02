/**
 * 가입·로그인·로그아웃 (#87, ID·비밀번호). 쿠키에는 무작위 토큰, DB에는 그 SHA-256만 둠
 *
 * 구현 가정: 아이디 4~20자(영문 소문자·숫자·_), 비밀번호 8~72자, 세션 30일, 10번 연속 틀리면 10분 잠금.
 * 구현 가정: 가입에는 팀이 참가자에게 나눠 주는 가입 코드(SWAN_SIGNUP_CODE)가 필요 — 주소를 아는 누구나 가입해 LLM 비용을
 *   쓰지 못하게. 운영에서 코드가 없거나 8자 미만이면 가입을 닫음. 로컬 개발에서 코드가 없으면 코드 없이 가입.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { AccountStore, LoginUser } from "@swan/db";
import { z } from "zod";
import { SESSION_COOKIE } from "@/lib/shared/auth-rules";
import { hashPassword, verifyPassword, wasteVerify } from "./password";

export const LOGIN_RULES = Object.freeze({ sessionDays: 30, maxFailures: 10, lockMinutes: 10, minSignupCode: 8 });

export class AuthError extends Error {
  constructor(
    readonly code: "INVALID_LOGIN" | "LOGIN_LOCKED" | "SIGNUP_CODE" | "SIGNUP_CLOSED",
    readonly status: 401 | 403 | 429,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

const LoginId = z.string().trim().toLowerCase().regex(/^[a-z0-9_]{4,20}$/, "아이디는 영문·숫자·_ 4~20자로 적어 주세요");
export const SignupBody = z.object({
  login_id: LoginId,
  password: z.string().min(8, "비밀번호는 8자 이상으로 적어 주세요").max(72, "비밀번호는 72자 이하로 적어 주세요"),
  code: z.string().trim().max(100).optional(),
}).strict();
/** 로그인은 형식을 따지지 않음 (틀린 형식도 "아이디 또는 비밀번호" 안내) */
export const LoginBody = z.object({ login_id: z.string().trim().toLowerCase().max(100), password: z.string().max(200) }).strict();

type Env = Record<string, string | undefined>;

/** 가입 상태: 닫힘 / 코드 필요 / 코드 없이 열림(로컬 개발) */
export function signupMode(env: Env = process.env): "closed" | "code" | "open" {
  const code = env["SWAN_SIGNUP_CODE"]?.trim();
  if (env["NODE_ENV"] === "production") return code && code.length >= LOGIN_RULES.minSignupCode ? "code" : "closed";
  return code ? "code" : "open";
}

const sha256 = (s: string) => createHash("sha256").update(s).digest();
export const tokenHash = (token: string) => sha256(token).toString("hex");

function checkSignupCode(given: string | undefined, env: Env): void {
  const mode = signupMode(env);
  if (mode === "open") return;
  if (mode === "closed") throw new AuthError("SIGNUP_CLOSED", 403, "지금은 가입을 받지 않아요");
  // 길이가 달라도 같은 시간이 걸리게 해시끼리 비교
  if (!timingSafeEqual(sha256(given ?? ""), sha256(env["SWAN_SIGNUP_CODE"]!.trim()))) throw new AuthError("SIGNUP_CODE", 403, "가입 코드가 맞지 않아요. 받은 코드를 확인해 주세요");
}

async function openSession(store: AccountStore, userId: string, now: Date): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(now.getTime() + LOGIN_RULES.sessionDays * 86_400_000);
  await store.startSession(userId, tokenHash(token), now, expiresAt);
  return { token, expiresAt };
}

export interface LoginResult {
  user: LoginUser;
  token: string;
  expiresAt: Date;
}

export async function signup(store: AccountStore, body: z.output<typeof SignupBody>, now: Date = new Date(), env: Env = process.env): Promise<LoginResult> {
  checkSignupCode(body.code, env);
  const user = await store.create({ login_id: body.login_id, password_hash: await hashPassword(body.password) });
  return { user, ...(await openSession(store, user.user_id, now)) };
}

export async function login(store: AccountStore, body: z.output<typeof LoginBody>, now: Date = new Date()): Promise<LoginResult> {
  // 아이디가 없는 것과 비밀번호가 틀린 것을 구별해 알려 주지 않음
  const invalid = () => new AuthError("INVALID_LOGIN", 401, "아이디 또는 비밀번호가 맞지 않아요");
  const cred = await store.findCredential(body.login_id);
  if (!cred) {
    await wasteVerify(body.password);
    throw invalid();
  }
  // 확인 전에 시도를 먼저 예약 — 동시에 많이 보내 잠금을 피하는 것을 막음 (#258 리뷰)
  const lockUntil = new Date(now.getTime() + LOGIN_RULES.lockMinutes * 60_000);
  if (!(await store.reserveAttempt(cred.user_id, now, LOGIN_RULES.maxFailures, lockUntil))) {
    const until = (await store.findCredential(body.login_id))?.locked_until ?? lockUntil;
    const wait = Math.max(1, Math.ceil((until.getTime() - now.getTime()) / 1000));
    throw new AuthError("LOGIN_LOCKED", 429, `비밀번호를 여러 번 틀려 잠시 잠겼어요. ${Math.ceil(wait / 60)}분 뒤에 다시 시도해 주세요`, wait);
  }
  if (!(await verifyPassword(body.password, cred.password_hash))) throw invalid();
  return { user: { user_id: cred.user_id, login_id: body.login_id }, ...(await openSession(store, cred.user_id, now)) };
}

/** Set-Cookie 값. 운영은 Secure(HTTPS에서만). 토큰이 없으면 지우기 */
export function sessionCookie(token: string | null, expiresAt: Date | null, env: Env = process.env): string {
  const parts = [`${SESSION_COOKIE}=${token ?? ""}`, "Path=/", "HttpOnly", "SameSite=Lax"];
  parts.push(token && expiresAt ? `Expires=${expiresAt.toUTCString()}` : "Max-Age=0");
  if (env["NODE_ENV"] === "production") parts.push("Secure");
  return parts.join("; ");
}
