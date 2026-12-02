// 로그인·가입 (#87)
import LoginForm from "./login-form";

export const metadata = { title: "로그인 — SWAN" };

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string | string[] }> }) {
  const { next } = await searchParams;
  return <LoginForm next={typeof next === "string" ? next : null} />;
}
