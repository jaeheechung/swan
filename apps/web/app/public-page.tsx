// 로그인 전에 보는 공개 화면(서비스 소개 /about, 개인정보처리방침 /privacy)의 공통 머리글과 연락처
// Google OAuth 심사(브랜드 확인)는 로그인 없이 볼 수 있는 홈페이지·개인정보처리방침을 요구함 (docs/04-deploy.md 9절)
import Link from "next/link";
import { connection } from "next/server";
import type { ReactNode } from "react";

/**
 * 문의 이메일. 저장소에 개인 이메일을 남기지 않으려고 환경변수(SWAN_CONTACT_EMAIL)로 받음.
 * 구현 가정: 없으면 이메일 대신 "SWAN 팀"만 표시. Google 동의 화면의 지원 이메일과 같은 값을 쓰는 것을 권장
 */
export async function contactEmail(): Promise<string | null> {
  await connection(); // 빌드 때가 아니라 요청 때 환경변수를 읽음
  const v = process.env["SWAN_CONTACT_EMAIL"]?.trim();
  return v && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : null;
}

export function Contact({ email }: { email: string | null }) {
  return email ? <a href={`mailto:${email}`}>{email}</a> : <>SWAN 팀</>;
}

export function PublicPage({ children }: { children: ReactNode }) {
  return (
    <div className="public">
      <header className="public-head">
        <Link href="/about" className="logo" aria-label="SWAN 소개">
          {/* eslint-disable-next-line @next/next/no-img-element -- 작은 정적 SVG라 next/image 최적화가 필요 없음 */}
          <img src="/swan-logo-stones-transparent.svg" alt="" className="logo-swan" width={164} height={130} />
          {/* eslint-disable-next-line @next/next/no-img-element -- 위와 같음 */}
          <img src="/swan-wordmark-brush.svg" alt="SWAN" className="logo-word" width={247} height={68} />
        </Link>
        <nav className="public-nav" aria-label="공개 화면">
          <Link href="/about">소개</Link>
          <Link href="/privacy">개인정보처리방침</Link>
          <Link href="/login" className="public-login">로그인</Link>
        </nav>
      </header>
      <article className="public-body">{children}</article>
    </div>
  );
}
