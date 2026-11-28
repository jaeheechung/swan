import type { ReactNode } from "react";
import { CourseColorProvider } from "./course-colors";
import SideNav from "./side-nav";
import { GrainDefs } from "./stone";
import "./globals.css";

export const metadata = {
  title: "SWAN — Study With AI Navigator",
  description: "시험기간 학습 계획 → 수행 → 기록 → 재계획",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="ko">
      <body>
        <GrainDefs />
        <CourseColorProvider>
          <div className="shell">
            <SideNav />
            <main className="content">{children}</main>
            <footer className="foot">
            {/* LLM_PROVIDER=gemini면 실제 서비스 AI, 아니면 데모(규칙 기반·고정 예시) (#165·#169) */}
            {process.env.LLM_PROVIDER === "gemini" ? "SWAN · 서비스 AI(Gemini) 연결됨" : "SWAN · 데모 모드 — 서비스 AI 없이 규칙 기반·고정 예시로 동작 중"}
          </footer>
          </div>
        </CourseColorProvider>
      </body>
    </html>
  );
}
