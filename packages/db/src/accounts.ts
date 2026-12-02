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

    /**
     * 비밀번호를 확인하기 **전에** 시도 한 번을 예약함. 잠겨 있으면 false.
     * 한 UPDATE 안에서 "잠기지 않았는지 확인 + 횟수 올리기 + max번째면 잠그기"를 함께 해, 요청을 동시에 많이 보내도
     * 잠기기 전에 확인받는 시도가 max번을 넘지 않음. 성공하면 startSession이 횟수와 잠금을 지움. 잠금이 풀린 뒤 첫 시도는 1부터 셈.
     */
    async reserveAttempt(userId: string, now: Date, max: number, lockUntil: Date): Promise<boolean> {
      const count = await db.$executeRaw`
        UPDATE "user_credential" SET
          "failed_count" = CASE WHEN "locked_until" IS NULL THEN "failed_count" + 1 ELSE 1 END,
          "locked_until" = CASE WHEN "locked_until" IS NULL AND "failed_count" + 1 >= ${max} THEN ${lockUntil}::timestamptz ELSE NULL END
        WHERE "user_id" = ${userId} AND ("locked_until" IS NULL OR "locked_until" <= ${now}::timestamptz)`;
      return count === 1;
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
