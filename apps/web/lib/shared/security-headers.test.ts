/** 보안 헤더 설정 (#282). 실제 응답 헤더는 next build && next start 후 curl로 확인 (PR 참고) */
import { describe, expect, it } from "vitest";
import nextConfig from "../../next.config";
import { SECURITY_HEADERS } from "./security-headers";

const value = (key: string) => SECURITY_HEADERS.find((h) => h.key === key)?.value;

describe("보안 헤더", () => {
  it("X-Powered-By를 끄고 모든 경로에 보안 헤더를 붙인다", async () => {
    expect(nextConfig.poweredByHeader).toBe(false);
    const rules = await nextConfig.headers!();
    expect(rules).toEqual([{ source: "/:path*", headers: SECURITY_HEADERS }]);
  });

  it("다른 사이트가 틀(iframe)로 넣지 못하고, 주소는 출처만 넘긴다", () => {
    expect(value("X-Frame-Options")).toBe("DENY");
    expect(value("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(value("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    expect(value("X-Content-Type-Options")).toBe("nosniff");
  });

  it("CSP는 Next 인라인 스크립트·스타일을 막는 지시어를 강제하지 않는다", () => {
    const csp = value("Content-Security-Policy") ?? "";
    for (const d of ["default-src", "script-src", "style-src", "connect-src", "form-action"]) expect(csp).not.toContain(d);
  });

  it("클립보드 복사는 막지 않는다", () => {
    expect(value("Permissions-Policy")).not.toContain("clipboard");
  });
});
