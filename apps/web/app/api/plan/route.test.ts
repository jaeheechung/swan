/** POST /api/plan 입력 검증 (#113 학습 강도). 검증에서 거르는 요청이라 DB·에이전트를 부르지 않음 */
import { describe, expect, it } from "vitest";
import { POST } from "./route";

const post = (body: unknown) =>
  POST(new Request("http://localhost/api/plan", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), undefined);

describe("POST /api/plan 학습 강도 검증", () => {
  it("허용하지 않은 강도는 400 VALIDATION, issues에 intensity 경로와 허용 값", async () => {
    for (const intensity of ["MAX", "standard", 3, null]) {
      const res = await post({ intensity });
      expect(res.status).toBe(400);
      const { error } = (await res.json()) as { error: { code: string; issues: { path: string; message: string }[] } };
      expect(error.code).toBe("VALIDATION");
      expect(error.issues).toEqual([{ path: "intensity", message: "학습 강도는 FOCUSED, STANDARD, REINFORCED 중 하나여야 합니다" }]);
    }
  });
});
