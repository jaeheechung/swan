/**
 * Google OAuth 토큰 저장 암호화 (#210 리뷰: refresh/access 토큰 평문 저장). 서버 전용
 *
 * AES-256-GCM. 저장 형식 "v1:<base64url(iv 12바이트 | tag 16바이트 | 암호문)>".
 * 키는 GOOGLE_TOKEN_KEY (32바이트를 base64 또는 hex로). 키가 없으면 Google 연동을 켜지 않음(google-calendar.ts googleConfig).
 * 구현 가정: 키를 바꾸면 저장된 토큰을 풀 수 없으므로 다시 연결해야 함(AUTH_FAILED로 안내).
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const PREFIX = "v1:";

/** GOOGLE_TOKEN_KEY → 32바이트 키 (형식이 틀리면 null) */
export function parseTokenKey(raw: string | undefined): Buffer | null {
  const v = raw?.trim();
  if (!v) return null;
  const key = /^[0-9a-f]{64}$/i.test(v) ? Buffer.from(v, "hex") : Buffer.from(v, "base64");
  return key.length === 32 ? key : null;
}

export function encryptToken(plain: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

/** 풀 수 없으면(키가 바뀜·손상) null */
export function decryptToken(stored: string, key: Buffer): string | null {
  if (!stored.startsWith(PREFIX)) return null;
  try {
    const raw = Buffer.from(stored.slice(PREFIX.length), "base64url");
    const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
