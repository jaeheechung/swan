/**
 * Google 캘린더 연동 (#210, F01 시간 조건 · §4.5 "캘린더 일정 변경"). 서버 전용
 *
 * - OAuth 2.0 (웹 서버 흐름): 연결 → Google 동의 화면 → 콜백에서 code를 토큰으로 바꿔 저장 → 일정 동기화.
 * - 동기화: 기본 캘린더(primary)의 오늘 ~ 마지막 시험일 일정을 읽어 바쁜 시간(calendar_busy_interval)으로 통째로 교체.
 *   재계획 때 스케줄러 busy로 넘어가 일정이 있는 시간대에는 배정하지 않음 (planning.ts loadReplanInput).
 * 외부 SDK(googleapis)를 추가하지 않고 REST를 fetch로 부릅니다. fetchImpl은 테스트에서 바꿔 끼움.
 *
 * 구현 가정: 범위는 읽기 전용 calendar.readonly + 계정 표시용 email. 종일 일정·'바쁨 아님(투명)'·거절한 일정·취소된 일정은 빼고,
 *   시각이 있는 일정만 바쁜 시간으로 봄 (종일 "시험기간" 같은 표시가 하루 전체를 막지 않게).
 * 구현 가정: GOOGLE_CLIENT_ID·GOOGLE_CLIENT_SECRET이 없으면 연동은 꺼진 상태(configured: false) — 나머지 기능은 그대로 동작.
 *   리디렉션 URI는 GOOGLE_REDIRECT_URI, 없으면 요청 출처 + /api/calendar/google/callback (Google 콘솔에 같은 값 등록 필요).
 */
import type { CalendarBusyInput } from "@swan/db";

export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_EVENTS_URL = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
export const GOOGLE_SCOPES = ["openid", "email", "https://www.googleapis.com/auth/calendar.readonly"];
export const CALLBACK_PATH = "/api/calendar/google/callback";
export const STATE_COOKIE = "swan_gcal_state";
/** 구현 가정: 한 번 동기화에서 읽는 일정 상한 (바쁜 시간 저장 상한 CALENDAR_BUSY_MAX와 같음) */
export const GOOGLE_EVENTS_MAX = 1000;

export type GoogleCalendarErrorCode = "NOT_CONFIGURED" | "NOT_CONNECTED" | "AUTH_FAILED" | "UPSTREAM";

/** NOT_CONFIGURED·NOT_CONNECTED는 409(먼저 설정·연결), AUTH_FAILED는 401(다시 연결), UPSTREAM은 502(잠시 뒤 다시) */
export class GoogleCalendarError extends Error {
  readonly status: number;
  constructor(
    readonly code: GoogleCalendarErrorCode,
    message: string,
  ) {
    super(message);
    this.status = code === "UPSTREAM" ? 502 : code === "AUTH_FAILED" ? 401 : 409;
  }
}

export interface GoogleConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string | null;
}

export function googleConfig(env: Record<string, string | undefined> = process.env): GoogleConfig | null {
  const clientId = env["GOOGLE_CLIENT_ID"]?.trim();
  const clientSecret = env["GOOGLE_CLIENT_SECRET"]?.trim();
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret, redirectUri: env["GOOGLE_REDIRECT_URI"]?.trim() || null };
}

export function requireConfig(env?: Record<string, string | undefined>): GoogleConfig {
  const c = googleConfig(env);
  if (!c) throw new GoogleCalendarError("NOT_CONFIGURED", "Google 캘린더 연동이 설정되지 않았어요 (GOOGLE_CLIENT_ID·GOOGLE_CLIENT_SECRET 필요)");
  return c;
}

/** 같은 사이트 안의 경로만 돌아갈 곳으로 받음 (열린 리디렉션 방지) */
export const safeReturn = (v: string | null) => (v && /^\/[A-Za-z0-9/_\-?=&.]*$/.test(v) && !v.startsWith("//") ? v : "/");

export const redirectUriFor = (config: GoogleConfig, origin: string) => config.redirectUri ?? `${origin}${CALLBACK_PATH}`;

/** 동의 화면 주소. access_type=offline + prompt=consent로 갱신 토큰을 받음 */
export function buildAuthUrl(config: GoogleConfig, redirectUri: string, state: string): string {
  const q = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: GOOGLE_SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
  });
  return `${GOOGLE_AUTH_URL}?${q}`;
}

export interface GoogleTokens {
  access_token: string;
  refresh_token: string | null;
  access_expires_at: string;
  email: string | null;
}

/** id_token(JWT)의 email (서명 검증 없이 표시용으로만 씀 — 토큰은 Google 토큰 엔드포인트에서 직접 받았음) */
export function emailFromIdToken(idToken: string | undefined): string | null {
  if (!idToken) return null;
  try {
    const payload = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")) as { email?: unknown };
    return typeof payload.email === "string" ? payload.email : null;
  } catch {
    return null;
  }
}

async function tokenRequest(body: Record<string, string>, now: Date, fetchImpl: typeof fetch): Promise<GoogleTokens> {
  let res: Response;
  try {
    res = await fetchImpl(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body).toString(),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new GoogleCalendarError("UPSTREAM", "Google에 연결하지 못했어요. 잠시 뒤 다시 시도해 주세요");
  }
  const data = (await res.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; expires_in?: number; id_token?: string; error?: string };
  if (!res.ok || !data.access_token) {
    // invalid_grant: 사용자가 권한을 취소했거나 갱신 토큰이 만료 → 다시 연결
    if (data.error === "invalid_grant" || res.status === 400 || res.status === 401) {
      throw new GoogleCalendarError("AUTH_FAILED", "Google 캘린더 권한이 만료되었거나 취소됐어요. 다시 연결해 주세요");
    }
    throw new GoogleCalendarError("UPSTREAM", `Google 토큰 요청 실패 (${res.status})`);
  }
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token ?? null,
    // 만료 1분 전에 갱신하도록 여유를 둠
    access_expires_at: new Date(now.getTime() + Math.max(0, (data.expires_in ?? 3600) - 60) * 1000).toISOString(),
    email: emailFromIdToken(data.id_token),
  };
}

export function exchangeCode(config: GoogleConfig, code: string, redirectUri: string, now = new Date(), fetchImpl: typeof fetch = fetch) {
  return tokenRequest({ code, client_id: config.clientId, client_secret: config.clientSecret, redirect_uri: redirectUri, grant_type: "authorization_code" }, now, fetchImpl);
}

export function refreshAccessToken(config: GoogleConfig, refreshToken: string, now = new Date(), fetchImpl: typeof fetch = fetch) {
  return tokenRequest({ refresh_token: refreshToken, client_id: config.clientId, client_secret: config.clientSecret, grant_type: "refresh_token" }, now, fetchImpl);
}

/** Google Calendar events.list 응답의 일정 하나 (쓰는 필드만) */
export interface GoogleEvent {
  id?: string;
  status?: string;
  summary?: string;
  transparency?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  attendees?: { self?: boolean; responseStatus?: string }[];
}

/** 일정 → 바쁜 구간. 빼는 것: 취소·종일·투명(바쁨 아님)·내가 거절한 일정, 시각이 뒤집힌 일정 */
export function eventsToBusy(events: GoogleEvent[]): CalendarBusyInput[] {
  const out: CalendarBusyInput[] = [];
  for (const e of events) {
    if (e.status === "cancelled" || e.transparency === "transparent") continue;
    if (e.attendees?.some((a) => a.self && a.responseStatus === "declined")) continue;
    const start = e.start?.dateTime;
    const end = e.end?.dateTime;
    if (!start || !end) continue; // 종일 일정
    const s = new Date(start);
    const en = new Date(end);
    if (!(s < en)) continue;
    out.push({ start: s.toISOString(), end: en.toISOString(), title: e.summary?.trim() || "(제목 없음)", event_key: e.id ? `google:${e.id}` : null });
  }
  return out.sort((a, b) => a.start.localeCompare(b.start)).slice(0, GOOGLE_EVENTS_MAX);
}

/** 기본 캘린더의 [timeMin, timeMax) 일정 (반복 일정은 하나씩 펼침, 쪽 넘김 포함) */
export async function listPrimaryEvents(accessToken: string, timeMin: string, timeMax: string, fetchImpl: typeof fetch = fetch): Promise<GoogleEvent[]> {
  const events: GoogleEvent[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 10; page++) {
    const q = new URLSearchParams({ singleEvents: "true", orderBy: "startTime", timeMin, timeMax, maxResults: "250", showDeleted: "false" });
    if (pageToken) q.set("pageToken", pageToken);
    let res: Response;
    try {
      res = await fetchImpl(`${GOOGLE_EVENTS_URL}?${q}`, { headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(15_000), cache: "no-store" });
    } catch {
      throw new GoogleCalendarError("UPSTREAM", "Google 캘린더에 연결하지 못했어요. 잠시 뒤 다시 시도해 주세요");
    }
    if (res.status === 401 || res.status === 403) throw new GoogleCalendarError("AUTH_FAILED", "Google 캘린더 권한이 없어요. 다시 연결해 주세요");
    if (!res.ok) throw new GoogleCalendarError("UPSTREAM", `Google 캘린더 응답 오류 (${res.status})`);
    const data = (await res.json()) as { items?: GoogleEvent[]; nextPageToken?: string };
    events.push(...(data.items ?? []));
    pageToken = data.nextPageToken;
    if (!pageToken || events.length >= GOOGLE_EVENTS_MAX) break;
  }
  return events;
}

/** 화면에 돌려주는 연결 상태 (토큰은 내보내지 않음) */
export interface GoogleCalendarStatus {
  configured: boolean;
  connected: boolean;
  email: string | null;
  connected_at: string | null;
  last_synced_at: string | null;
  event_count: number;
}
