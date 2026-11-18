import type { ReactNode } from "react";
import Link from "next/link";
import "./globals.css";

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
      <body>
        <header className="nav">
          <Link href="/"><strong>SWAN</strong></Link>
          {nav.map((n) => (
            <Link key={n.href} href={n.href}>{n.label}</Link>
          ))}
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}
