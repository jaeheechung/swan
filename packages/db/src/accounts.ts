/**
 * 로그인 계정·세션 저장 (#87, Google 로그인 #261). Google과의 통신과 쿠키는 웹(apps/web/lib/server)이 맡고, 여기서는 저장만 함.
 * 학습 데이터는 repository.ts — 모든 조회가 ownerId로 좁혀지고, 그 ownerId는 여기의 세션 사용자에서만 나옴.
 */
import { randomUUID } from "node:crypto";
import type { Db } from "./client";

export interface LoginUser {
  user_id: string;
  email: string;
}
/** 확인을 마친 Google 계정 */
export interface GoogleIdentity {
  sub: string;
  email: string;
}

/** 가입 인원 확인과 생성을 한 줄로 세우는 advisory 잠금 키. 구현 가정: 0x53574153 = "SWAS" */
const SIGNUP_LOCK = 0x53574153;

export type AccountStore = ReturnType<typeof createAccountStore>;

export function createAccountStore(db: Db) {
  return {
    /** 이미 가입한 사람인지 (google_sub로만 찾음). 이메일이 바뀌었으면 새 값으로 고침 */
    async find(g: GoogleIdentity): Promise<LoginUser | null> {
      const row = await db.googleAccount.findUnique({ where: { google_sub: g.sub } });
      if (!row) return null;
      if (row.email !== g.email) await db.googleAccount.update({ where: { user_id: row.user_id }, data: { email: g.email } });
      return { user_id: row.user_id, email: g.email };
    },

    /** 가입 인원 */
    count: () => db.googleAccount.count(),

    /**
     * 새 계정. 인원이 limit에 찼으면 null. 확인과 생성이 한 잠금 안이라 동시에 와도 limit을 넘지 않고,
     * 같은 계정이 두 번 와도(버튼을 두 번 누름) 한 계정만 생김.
     */
    async create(g: GoogleIdentity, limit: number | null): Promise<LoginUser | null> {
      return db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SIGNUP_LOCK}::int, 0)`;
        const existing = await tx.googleAccount.findUnique({ where: { google_sub: g.sub } });
        if (existing) return { user_id: existing.user_id, email: existing.email };
        if (limit !== null && (await tx.googleAccount.count()) >= limit) return null;
        const user_id = `user_${randomUUID()}`;
        // display_name에 이메일을 넣지 않음 (분석 자료로 새지 않게)
        await tx.appUser.create({ data: { user_id, display_name: "참가자", google_account: { create: { google_sub: g.sub, email: g.email } } } });
        return { user_id, email: g.email };
      });
    },

    /** 세션 만들기. 그 사용자의 만료된 세션도 정리 */
    async startSession(userId: string, tokenHash: string, now: Date, expiresAt: Date): Promise<void> {
      await db.$transaction([
        db.loginSession.deleteMany({ where: { user_id: userId, expires_at: { lte: now } } }),
        db.loginSession.create({ data: { token_hash: tokenHash, user_id: userId, expires_at: expiresAt } }),
      ]);
    },

    /** 세션 토큰 해시 → 사용자. 없거나 만료됐으면 null */
    async sessionUser(tokenHash: string, now: Date): Promise<LoginUser | null> {
      const s = await db.loginSession.findUnique({ where: { token_hash: tokenHash }, select: { user_id: true, expires_at: true, user: { select: { google_account: { select: { email: true } } } } } });
      if (!s || s.expires_at <= now || !s.user.google_account) return null;
      return { user_id: s.user_id, email: s.user.google_account.email };
    },

    async endSession(tokenHash: string): Promise<void> {
      await db.loginSession.deleteMany({ where: { token_hash: tokenHash } });
    },
  };
}
