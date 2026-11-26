import type { ReactNode } from "react";
import Link from "next/link";
import SideNav from "./side-nav";
import "./globals.css";

export const metadata = {
  title: "SWAN — Study With AI Navigator",
  description: "시험기간 학습 계획 → 수행 → 기록 → 재계획",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="ko">
      <body>
        <div className="shell">
          <header className="topbar">
            <Link href="/" className="brand">
              <span className="brand-name">
                SWAN<span className="brand-sub">데모 모드 · 가짜 AI 응답(mock)으로 동작 중</span>
              </span>
            </Link>
            <SideNav />
          </header>
          <main className="content">{children}</main>
        </div>
      </body>
    </html>
  );
}
