/**
 * 사용자 테스트 운영용 조회·삭제·오류 기록 (#237, #239). 운영 스크립트(apps/web/scripts/beta-admin.ts)와 오류 처리(http.ts)만 씀 — API로 열지 않음.
 */
import { createHash } from "node:crypto";
import type { Db } from "./client";
import { NotFoundError } from "./errors";
import { createRepository } from "./repository";

export interface ServerErrorInput {
  ref: string;
  method: string;
  route: string;
  status: number;
  kind: string;
  user_id: string | null;
}

/** 가명: 같은 사용자는 언제나 같은 값 (user_id가 무작위 UUID라 되짚을 수 없음) */
export const pseudonym = (userId: string) => `P-${createHash("sha256").update(userId).digest("hex").slice(0, 10)}`;

export function createAdminStore(db: Db) {
  const requireUser = async (loginId: string) => {
    const cred = await db.userCredential.findUnique({ where: { login_id: loginId }, select: { user_id: true } });
    if (!cred) throw new NotFoundError(`아이디(${loginId})를 찾을 수 없습니다`);
    return cred.user_id;
  };

  return {
    recordServerError: async (e: ServerErrorInput): Promise<void> => void (await db.serverError.create({ data: e })),
    listServerErrors: (limit = 50) => db.serverError.findMany({ orderBy: { at: "desc" }, take: limit }),
    /** DB 연결과 마지막으로 적용된 마이그레이션 (없으면 null) */
    async health(): Promise<{ last_migration: string | null }> {
      const rows = await db.$queryRaw<{ migration_name: string }[]>`SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name DESC LIMIT 1`;
      return { last_migration: rows[0]?.migration_name ?? null };
    },

    /** 로그인 계정 목록 (데모 사용자 제외) */
    async listUsers() {
      const rows = await db.userCredential.findMany({ orderBy: { created_at: "asc" }, select: { login_id: true, user_id: true, created_at: true, user: { select: { _count: { select: { courses: true, blocks: true } } } } } });
      return rows.map((r) => ({ login_id: r.login_id, pseudonym: pseudonym(r.user_id), created_at: r.created_at, courses: r.user._count.courses, blocks: r.user._count.blocks }));
    },

    /**
     * 분석용 내보내기 (loginId를 주면 그 사람만). 아이디·비밀번호·세션·Google 토큰·시간표 주소는 어떤 경우에도 넣지 않음.
     * withText=false면 자유 입력(다시 시작 메모·수행 메모·붙여넣은 원문·시험범위)도 뺌.
     */
    async exportUsers(opts: { loginId?: string; withText?: boolean } = {}) {
      const text = opts.withText === true;
      const ids = opts.loginId ? [await requireUser(opts.loginId)] : (await db.userCredential.findMany({ select: { user_id: true }, orderBy: { created_at: "asc" } })).map((c) => c.user_id);
      const users = [];
      for (const user_id of ids) {
        const ofTask = { task: { course: { owner_id: user_id } } };
        const [courses, tasks, blocks, sessions, progress, choices, agent_calls] = await Promise.all([
          db.course.findMany({
            where: { owner_id: user_id },
            omit: { owner_id: true },
            include: { chapters: { include: { units: true } }, problem_sets: { include: { exam_set: true } }, sources: { omit: { raw_text: !text, exam_scope: !text } } },
          }),
          db.task.findMany({ where: { course: { owner_id: user_id } }, omit: { resume_note: !text }, include: { plan_meta: true, hold_candidate: true, items: true } }),
          db.scheduleBlock.findMany({ where: { user_id }, omit: { user_id: true }, orderBy: { start_at: "asc" } }),
          db.executionSession.findMany({ where: ofTask, include: { events: { orderBy: { at: "asc" } } }, orderBy: { started_at: "asc" } }),
          db.progressRecord.findMany({ where: ofTask, omit: { note: !text }, orderBy: { created_at: "asc" } }),
          db.coreConflictChoice.findMany({ where: { owner_id: user_id }, omit: { owner_id: true } }),
          db.agentCall.findMany({ where: { user_id }, omit: { user_id: true }, orderBy: { started_at: "asc" } }),
        ]);
        users.push({ user: pseudonym(user_id), courses, tasks, blocks, sessions, progress, core_conflict_choices: choices, agent_calls });
      }
      return users;
    },

    /** LLM 사용량: 사용자(가명)·단계·한국 날짜별 호출 수·실패 수·토큰 합계 */
    async usage() {
      const rows = await db.$queryRaw<{ user_id: string; step: string; day: string; calls: number; failed: number; tokens: number }[]>`
        SELECT user_id, step, to_char(started_at AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD') AS day,
               count(*)::int AS calls, (count(*) FILTER (WHERE ok IS DISTINCT FROM true))::int AS failed, coalesce(sum(total_tokens), 0)::int AS tokens
        FROM agent_call GROUP BY 1, 2, 3 ORDER BY 3, 1, 2`;
      return rows.map(({ user_id, ...r }) => ({ user: pseudonym(user_id), ...r }));
    },

    /** 한 사람의 계정과 데이터를 모두 지움. 진행 중인 재계획과 겹치지 않게 소유자 잠금으로 학습 데이터부터 지움. 되돌릴 수 없음 */
    async deleteUser(loginId: string): Promise<void> {
      const user_id = await requireUser(loginId);
      await createRepository(db).resetUserData(user_id);
      await db.$transaction([db.serverError.updateMany({ where: { user_id }, data: { user_id: null } }), db.appUser.delete({ where: { user_id } })]);
    },
  };
}
