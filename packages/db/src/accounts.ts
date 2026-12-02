/**
 * 로그인 계정·세션 저장 (#87). 비밀번호 해시 계산과 쿠키는 웹(apps/web/lib/server)이 맡고, 여기서는 저장만 함.
 * 학습 데이터는 repository.ts — 모든 조회가 ownerId로 좁혀지고, 그 ownerId는 여기의 세션 사용자에서만 나옴.
 */
import { randomUUID } from "node:crypto";
import type { Db } from "./client";
import { LoginIdTakenError, NotFoundError } from "./errors";
import { Prisma } from "./generated/prisma/client";

export interface AccountCredential {
  user_id: string;
  password_hash: string;
  locked_until: Date | null;
}
export interface LoginUser {
  user_id: string;
  login_id: string;
}

export type AccountStore = ReturnType<typeof createAccountStore>;

export function createAccountStore(db: Db) {
  return {
    /** 계정 만들기. login_id는 소문자로 바꾼 값을 받음. 겹치면 LoginIdTakenError (동시에 와도 유니크 제약으로 하나만 성공) */
    async create(input: { login_id: string; password_hash: string }): Promise<LoginUser> {
      const user_id = `user_${randomUUID()}`;
      try {
        await db.appUser.create({ data: { user_id, display_name: input.login_id, credential: { create: input } } });
      } catch (e) {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw new LoginIdTakenError();
        throw e;
      }
      return { user_id, login_id: input.login_id };
    },

    async findCredential(loginId: string): Promise<AccountCredential | null> {
      return db.userCredential.findUnique({ where: { login_id: loginId }, select: { user_id: true, password_hash: true, locked_until: true } });
    },

    /** 비밀번호가 틀림: 횟수를 늘리고, max번째면 lockUntil까지 잠그고 횟수를 0으로 */
    async recordFailure(userId: string, max: number, lockUntil: Date): Promise<void> {
      const { failed_count } = await db.userCredential.update({ where: { user_id: userId }, data: { failed_count: { increment: 1 } }, select: { failed_count: true } });
      if (failed_count >= max) await db.userCredential.update({ where: { user_id: userId }, data: { failed_count: 0, locked_until: lockUntil } });
    },

    /** 로그인 성공: 실패 기록을 지우고 세션을 만듦. 그 사용자의 만료된 세션도 정리 */
    async startSession(userId: string, tokenHash: string, now: Date, expiresAt: Date): Promise<void> {
      await db.$transaction([
        db.userCredential.update({ where: { user_id: userId }, data: { failed_count: 0, locked_until: null } }),
        db.loginSession.deleteMany({ where: { user_id: userId, expires_at: { lte: now } } }),
        db.loginSession.create({ data: { token_hash: tokenHash, user_id: userId, expires_at: expiresAt } }),
      ]);
    },

    /** 세션 토큰 해시 → 사용자. 없거나 만료됐으면 null */
    async sessionUser(tokenHash: string, now: Date): Promise<LoginUser | null> {
      const s = await db.loginSession.findUnique({ where: { token_hash: tokenHash }, select: { user_id: true, expires_at: true, user: { select: { credential: { select: { login_id: true } } } } } });
      if (!s || s.expires_at <= now || !s.user.credential) return null;
      return { user_id: s.user_id, login_id: s.user.credential.login_id };
    },

    async endSession(tokenHash: string): Promise<void> {
      await db.loginSession.deleteMany({ where: { token_hash: tokenHash } });
    },

    /** 비밀번호 바꾸기(운영 스크립트): 잠금을 풀고 그 사용자의 모든 기기에서 로그아웃 */
    async setPassword(loginId: string, passwordHash: string): Promise<LoginUser> {
      const cred = await db.userCredential.findUnique({ where: { login_id: loginId } });
      if (!cred) throw new NotFoundError(`아이디(${loginId})를 찾을 수 없습니다`);
      await db.$transaction([
        db.userCredential.update({ where: { user_id: cred.user_id }, data: { password_hash: passwordHash, failed_count: 0, locked_until: null } }),
        db.loginSession.deleteMany({ where: { user_id: cred.user_id } }),
      ]);
      return { user_id: cred.user_id, login_id: loginId };
    },
  };
}
