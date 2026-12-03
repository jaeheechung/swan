/** 처리하지 못한 오류의 참조 번호 (#239, DB 없음) */
import { describe, expect, it, vi } from "vitest";
import { errorKind } from "./error-log";
import { handler } from "./http";

const call = async (e: unknown) => {
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const res = await handler(async () => Promise.reject(e))(new Request("http://localhost/api/x?secret=1"), undefined);
  const lines = log.mock.calls.map((c) => String(c[0]));
  log.mockRestore();
  return { res, body: (await res.json()) as { error: { code: string; message: string; ref: string } }, lines };
};

describe("서버 오류 참조 번호", () => {
  it("500 응답과 서버 로그에 같은 번호가 있고, 오류 내용은 응답에 나가지 않는다", async () => {
    const { res, body, lines } = await call(new Error("비밀 내용"));
    expect(res.status).toBe(500);
    expect(body.error.ref).toMatch(/^[0-9A-F]{8}$/);
    expect(body.error.message).toContain(body.error.ref);
    expect(JSON.stringify(body)).not.toContain("비밀 내용");
    expect(lines).toEqual([expect.stringContaining(`ref=${body.error.ref} GET /api/x`)]);
    expect(lines[0]).not.toContain("secret=1");
  });

  it("DB 대기 초과(P2028)는 503 BUSY + Retry-After, 예상한 오류에는 번호가 없다", async () => {
    const busy = await call(Object.assign(new Error("x"), { name: "PrismaClientKnownRequestError", code: "P2028" }));
    expect([busy.res.status, busy.body.error.code, busy.res.headers.get("retry-after")]).toEqual([503, "BUSY", "5"]);
    const { NotFoundError } = await import("@swan/db");
    const known = await call(new NotFoundError("없음"));
    expect([known.res.status, known.body.error.ref, known.lines.length]).toEqual([404, undefined, 0]);
  });

  it("기록하는 종류에는 메시지가 들어가지 않는다", () => {
    expect(errorKind(Object.assign(new Error("사용자 입력"), { code: "P2028" }))).toBe("Error:P2028");
    expect(errorKind({ name: "이상한 이름 <x>" })).toBe("Unknown");
  });
});
