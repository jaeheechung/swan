import type { ReactNode } from "react";
import Link from "next/link";

export const metadata = {
  title: "SWAN — Study With AI Navigator",
  description: "시험기간 학습 계획 → 수행 → 기록 → 재계획",
};

const nav = [
  { href: "/plan/new", label: "S01 계획 만들기" },
  { href: "/schedule", label: "S02 스케줄" },
  { href: "/tasks", label: "S03 전체 과업" },
];

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="ko">
      <body style={{ fontFamily: "system-ui, sans-serif", margin: 0 }}>
        <header style={{ display: "flex", gap: 16, padding: "12px 20px", borderBottom: "1px solid #ddd" }}>
          <Link href="/"><strong>SWAN</strong></Link>
          {nav.map((n) => (
            <Link key={n.href} href={n.href}>{n.label}</Link>
          ))}
        </header>
        <main style={{ padding: 20 }}>{children}</main>
      </body>
    </html>
  );
}
