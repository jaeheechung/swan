import type { ReactNode } from "react";
import { CourseColorProvider } from "./course-colors";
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
        <CourseColorProvider>
          <div className="shell">
            <SideNav />
            <main className="content">{children}</main>
            <footer className="foot">SWAN · 데모 모드 — 가짜 AI 응답(mock)으로 동작 중</footer>
          </div>
        </CourseColorProvider>
      </body>
    </html>
  );
}
