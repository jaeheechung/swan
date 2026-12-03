// Google 로그인 (#261). 초대 링크: /login?code=<가입 코드>
import type { Metadata } from "next";
import { LOGIN_ERROR_TEXT, type LoginErrorCode } from "@/lib/shared/auth-rules";
import LoginForm from "./login-form";

// 초대 링크에 가입 코드가 들어 있으므로 검색·다른 사이트로 주소가 새지 않게
export const metadata: Metadata = { title: "로그인 — SWAN", robots: { index: false }, referrer: "strict-origin" };

export default async function LoginPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const q = await searchParams;
  const one = (k: string) => (typeof q[k] === "string" ? q[k] : null);
  const error = one("error");
  const known = error !== null && Object.hasOwn(LOGIN_ERROR_TEXT, error) ? (error as LoginErrorCode) : null;
  const ref = /^[0-9A-F]{8}$/.test(one("ref") ?? "") ? one("ref") : null;
  return <LoginForm next={one("next")} code={one("code")?.slice(0, 100) ?? ""} error={known} errorRef={ref} />;
}
