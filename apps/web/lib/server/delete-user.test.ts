/** 운영 명령 delete-user가 Google 캘린더 권한을 먼저 취소 (#281) — 가짜 저장소·가짜 fetch */
import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { type DeleteUserAdmin, deleteUserAndRevokeGoogle, googleRevokeMessage } from "./delete-user";
import { GOOGLE_REVOKE_URL } from "./google-calendar";
import { encryptToken } from "./token-crypto";

const KEY = randomBytes(32);
const ENV = { GOOGLE_TOKEN_KEY: KEY.toString("base64") };
const EMAIL = "user@example.com";

function fakeAdmin(stored: Awaited<ReturnType<DeleteUserAdmin["storedGoogleTokens"]>>) {
  const calls: string[] = [];
  const admin: DeleteUserAdmin = {
    storedGoogleTokens: async () => (calls.push("tokens"), stored),
    deleteUser: async () => void calls.push("delete"),
  };
  return { admin, calls };
}

const okFetch = (ok = true) => vi.fn(async (..._args: Parameters<typeof fetch>) => new Response(null, { status: ok ? 200 : 400 }));

describe("delete-user Google 권한 취소 (#281)", () => {
  it("연결이 있으면 refresh token을 복호화해 취소를 요청한 뒤 삭제", async () => {
    const { admin, calls } = fakeAdmin({ refresh_token: encryptToken("REFRESH-1", KEY), access_token: encryptToken("ACCESS-1", KEY) });
    const fetchImpl = vi.fn(async (..._args: Parameters<typeof fetch>) => (calls.push("revoke"), new Response(null, { status: 200 })));
    expect(await deleteUserAndRevokeGoogle(admin, EMAIL, { env: ENV, fetchImpl })).toEqual({ google: "REVOKED" });
    expect(calls).toEqual(["tokens", "revoke", "delete"]);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(GOOGLE_REVOKE_URL);
    expect(String(init?.body)).toBe("token=REFRESH-1");
  });

  it("Google이 실패하거나 네트워크 오류여도 삭제는 계속하고 FAILED", async () => {
    for (const fetchImpl of [okFetch(false), vi.fn(async () => Promise.reject(new Error("offline")))]) {
      const { admin, calls } = fakeAdmin({ refresh_token: encryptToken("R", KEY), access_token: null });
      expect(await deleteUserAndRevokeGoogle(admin, EMAIL, { env: ENV, fetchImpl: fetchImpl as typeof fetch })).toEqual({ google: "FAILED" });
      expect(calls).toEqual(["tokens", "delete"]);
    }
  });

  it("GOOGLE_TOKEN_KEY가 없거나 틀리면 취소를 건너뛰고(요청 없음) 삭제, 경고 문구", async () => {
    for (const env of [{}, { GOOGLE_TOKEN_KEY: "short" }]) {
      const { admin, calls } = fakeAdmin({ refresh_token: encryptToken("R", KEY), access_token: null });
      const fetchImpl = okFetch();
      expect(await deleteUserAndRevokeGoogle(admin, EMAIL, { env, fetchImpl })).toEqual({ google: "NO_KEY" });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(calls).toEqual(["tokens", "delete"]);
    }
    expect(googleRevokeMessage("NO_KEY")).toEqual({ warn: true, text: expect.stringContaining("GOOGLE_TOKEN_KEY") });
  });

  it("키가 바뀌어 refresh token을 풀 수 없으면 access token으로, 둘 다 안 되면 UNREADABLE (삭제는 함)", async () => {
    const other = randomBytes(32);
    const fallback = fakeAdmin({ refresh_token: encryptToken("R", other), access_token: encryptToken("ACCESS-2", KEY) });
    const fetchImpl = okFetch();
    expect(await deleteUserAndRevokeGoogle(fallback.admin, EMAIL, { env: ENV, fetchImpl })).toEqual({ google: "REVOKED" });
    expect(String(fetchImpl.mock.calls[0]![1]?.body)).toBe("token=ACCESS-2");

    const { admin, calls } = fakeAdmin({ refresh_token: encryptToken("R", other), access_token: null });
    expect(await deleteUserAndRevokeGoogle(admin, EMAIL, { env: ENV, fetchImpl: okFetch() })).toEqual({ google: "UNREADABLE" });
    expect(calls).toEqual(["tokens", "delete"]);
  });

  it("연결이 없으면 요청 없이 삭제만, 사람이 없으면 아무것도 하지 않고 오류", async () => {
    const { admin, calls } = fakeAdmin(null);
    const fetchImpl = okFetch();
    expect(await deleteUserAndRevokeGoogle(admin, EMAIL, { env: ENV, fetchImpl })).toEqual({ google: "NOT_CONNECTED" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(calls).toEqual(["tokens", "delete"]);

    const deleteUser = vi.fn(async () => {});
    const missing: DeleteUserAdmin = { storedGoogleTokens: async () => Promise.reject(new Error("찾을 수 없습니다")), deleteUser };
    await expect(deleteUserAndRevokeGoogle(missing, EMAIL, { env: ENV, fetchImpl })).rejects.toThrow("찾을 수 없습니다");
    expect(deleteUser).not.toHaveBeenCalled();
  });
});
