/**
 * 운영 명령 delete-user (#281): 계정을 지우기 전에 Google 캘린더 접근 권한부터 취소. 서버 전용 (apps/web/scripts/beta-admin.ts가 씀)
 *
 * 캘린더 연결 해제(disconnectGoogleCalendarAndReplan)와 같이 저장된 refresh token을 복호화해 Google에 취소를 요청합니다.
 * 취소는 최선 노력 — 키가 없거나, 토큰을 풀 수 없거나, Google이 실패해도 계정 삭제는 계속하고 결과만 돌려줍니다.
 * 구현 가정: 복호화 키는 GOOGLE_TOKEN_KEY만 봄 (취소에는 client id·secret이 필요 없음). refresh token을 풀 수 없으면 access token으로 시도.
 */
import { revokeToken } from "./google-calendar";
import { decryptToken, parseTokenKey } from "./token-crypto";

export type GoogleRevokeResult = "NOT_CONNECTED" | "REVOKED" | "FAILED" | "NO_KEY" | "UNREADABLE";

/** @swan/db createAdminStore 중 필요한 부분 (테스트에서 가짜로 바꿔 끼움) */
export interface DeleteUserAdmin {
  storedGoogleTokens(email: string): Promise<{ refresh_token: string; access_token: string | null } | null>;
  deleteUser(email: string): Promise<void>;
}

export async function deleteUserAndRevokeGoogle(
  admin: DeleteUserAdmin,
  email: string,
  deps: { env?: Record<string, string | undefined>; fetchImpl?: typeof fetch } = {},
): Promise<{ google: GoogleRevokeResult }> {
  // 사람이 없으면 여기서 NotFoundError — 아무것도 하지 않음
  const google = await revokeStoredGoogle(await admin.storedGoogleTokens(email), deps);
  await admin.deleteUser(email);
  return { google };
}

async function revokeStoredGoogle(
  stored: { refresh_token: string; access_token: string | null } | null,
  { env = process.env, fetchImpl = fetch }: { env?: Record<string, string | undefined>; fetchImpl?: typeof fetch },
): Promise<GoogleRevokeResult> {
  if (!stored) return "NOT_CONNECTED";
  const key = parseTokenKey(env["GOOGLE_TOKEN_KEY"]);
  if (!key) return "NO_KEY";
  const token = decryptToken(stored.refresh_token, key) ?? (stored.access_token ? decryptToken(stored.access_token, key) : null);
  if (!token) return "UNREADABLE";
  return (await revokeToken(token, fetchImpl)) ? "REVOKED" : "FAILED";
}

const MANUAL = "참가자에게 Google 계정 > 보안 > 서드 파티 연결(https://myaccount.google.com/connections)에서 SWAN을 지우도록 안내하세요";

/** 운영자에게 보여 줄 결과 문구. warn이면 stderr로 */
export function googleRevokeMessage(result: GoogleRevokeResult): { warn: boolean; text: string } {
  switch (result) {
    case "NOT_CONNECTED":
      return { warn: false, text: "Google 캘린더 연결 없음 — 취소할 권한 없음" };
    case "REVOKED":
      return { warn: false, text: "Google 캘린더 접근 권한을 취소했습니다" };
    case "FAILED":
      return { warn: true, text: `경고: Google 캘린더 권한 취소 요청이 실패했습니다(이미 취소됐거나 Google 오류). ${MANUAL}` };
    case "NO_KEY":
      return { warn: true, text: `경고: GOOGLE_TOKEN_KEY가 없거나 형식이 틀려 Google 캘린더 권한 취소를 건너뛰었습니다. ${MANUAL}` };
    case "UNREADABLE":
      return { warn: true, text: `경고: 저장된 Google 토큰을 풀 수 없어(키가 바뀜) 권한 취소를 건너뛰었습니다. ${MANUAL}` };
  }
}
