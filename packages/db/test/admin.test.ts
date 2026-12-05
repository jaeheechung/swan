/** 사용자 테스트 운영 도구 (#237, #239): 한 사람만 내보내고 한 사람만 지운다 (테스트 DB) */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createAccountStore } from "../src/accounts";
import { createAdminStore, pseudonym } from "../src/admin";
import { NotFoundError } from "../src/errors";
import { createRepository } from "../src/repository";
import { createTestDb, testDbUrl, truncateAll } from "./helpers";

describe.skipIf(!testDbUrl)("운영 도구 (테스트 DB)", () => {
  const db = createTestDb();
  const admin = createAdminStore(db);
  const accounts = createAccountStore(db);
  const repo = createRepository(db);
  let a: string;
  let b: string;

  afterAll(() => db.$disconnect());
  beforeEach(async () => {
    await truncateAll(db);
    a = (await accounts.create({ sub: "SECRET-SUB-A", email: "user_a@example.com" }, null))!.user_id;
    b = (await accounts.create({ sub: "SECRET-SUB-B", email: "user_b@example.com" }, null))!.user_id;
    for (const [id, name] of [[a, "A과목"], [b, "B과목"]] as const) {
      const c = await repo.createCourse(id, { name, exam_date: "2026-12-21" });
      await repo.saveExternalSource(id, c.course_id, "SYLLABUS", `${name} 원문`);
      await db.replanEvent.create({ data: { event_id: `replan-${name}`, user_id: id, at: new Date("2026-12-01T16:00:00Z"), trigger: "MANUAL", summary: { blocks: [], holds: [], core_conflict: null } } });
      await db.agentCall.create({ data: { call_id: `call-${name}`, user_id: id, step: "readSyllabus", started_at: new Date("2026-12-01T16:00:00Z"), ok: name === "A과목", total_tokens: 100 } });
    }
    await repo.saveGoogleCalendarConnection(a, { email: "a@example.com", refresh_token: "SECRET-TOKEN", access_token: "SECRET-ACCESS", access_expires_at: "2026-12-02T00:00:00Z", connected_at: "2026-12-01T00:00:00Z" });
  });

  it("내보내기: 고른 사람만, 가명으로. 이메일·계정 번호·토큰은 없고 원문은 옵션을 줄 때만", async () => {
    const one = await admin.exportUsers({ email: "user_a@example.com" });
    expect(one.map((u) => u.user)).toEqual([pseudonym(a)]);
    // #238 재계획 이력도 그 사람 것만 (자유 입력이 없어 withText와 무관)
    expect(one[0]!.replan_events).toEqual([{ event_id: "replan-A과목", at: new Date("2026-12-01T16:00:00Z"), trigger: "MANUAL", summary: { blocks: [], holds: [], core_conflict: null } }]);
    const plain = JSON.stringify(await admin.exportUsers());
    expect(plain).toContain("A과목");
    expect(plain).toContain("B과목");
    const full = JSON.stringify(await admin.exportUsers({ withText: true }));
    for (const s of [plain, full]) for (const secret of ["SECRET", "user_a", "a@example.com", a, b]) expect(s, secret).not.toContain(secret);
    expect(plain).not.toContain("원문");
    expect(full).toContain("A과목 원문");
    // 빈 이메일을 "전체"로 보지 않음
    for (const email of ["없음", ""]) await expect(admin.exportUsers({ email })).rejects.toThrow(NotFoundError);
  });

  it("LLM 사용량: 사용자·단계·한국 날짜별 호출·실패·토큰", async () => {
    const rows = await admin.usage();
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual({ user: pseudonym(a), step: "readSyllabus", day: "2026-12-02", calls: 1, failed: 0, tokens: 100 });
    expect(rows).toContainEqual({ user: pseudonym(b), step: "readSyllabus", day: "2026-12-02", calls: 1, failed: 1, tokens: 100 });
  });

  it("삭제: A의 계정·데이터만 사라지고 B는 그대로. 오류 기록은 남되 사용자 표시만 지움", async () => {
    await admin.recordServerError({ ref: "ABCD1234", method: "GET", route: "/api/x", status: 500, kind: "Error", user_id: a });
    const before = JSON.stringify(await admin.exportUsers({ email: "user_b@example.com", withText: true }));
    await admin.deleteUser("USER_A@example.com");
    expect((await admin.listUsers()).map((u) => u.email)).toEqual(["user_b@example.com"]);
    expect(JSON.stringify(await admin.exportUsers({ email: "user_b@example.com", withText: true }))).toBe(before);
    expect(await db.course.count({ where: { owner_id: a } })).toBe(0);
    expect(await db.googleCalendarConnection.count()).toBe(0);
    expect(await db.replanEvent.findMany({ select: { user_id: true } })).toEqual([{ user_id: b }]);
    expect(await admin.listServerErrors()).toEqual([expect.objectContaining({ ref: "ABCD1234", user_id: null })]);
    await expect(admin.deleteUser("USER_A@example.com")).rejects.toThrow(NotFoundError);
  });

  it("상태 확인: 마지막 마이그레이션 이름을 돌려준다", async () => {
    expect(await admin.health()).toEqual({ last_migration: expect.stringMatching(/^2026\d{10}_/), failed_migrations: 0 });
  });
});
