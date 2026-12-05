import type { ReactNode } from "react";
import { CourseColorProvider } from "./course-colors";
import SideNav from "./side-nav";
import "./globals.css";

export const metadata = {
  title: "SWAN — Study With AI Navigator",
  description: "시험기간 학습 계획 → 수행 → 기록 → 재계획",
  // 카카오톡·게시판에 링크를 붙였을 때 보이는 미리보기
  openGraph: { title: "SWAN — 시험기간 공부 계획", description: "강의계획서를 올리면 시험일까지 공부할 것을 나눠 시간표에 놓아 줘요.", siteName: "SWAN", locale: "ko_KR", type: "website" },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="ko">
      <body>
        <CourseColorProvider>
          <div className="shell">
            <SideNav />
            <main className="content">{children}</main>
            <footer className="foot">
              {/* LLM_PROVIDER=gemini면 실제 서비스 AI, 아니면 데모(규칙 기반·고정 예시) (#165·#169) */}
              {process.env.LLM_PROVIDER === "gemini" ? "SWAN · 서비스 AI(Gemini) 연결됨" : "SWAN · 데모 모드 — 서비스 AI 없이 규칙 기반·고정 예시로 동작 중"}
              {/* 개인정보처리방침은 모든 화면에서 찾을 수 있게 (Google OAuth 심사 요건) */}
              <span className="foot-links">
                <a href="/about">서비스 소개</a>
                <a href="/privacy">개인정보처리방침</a>
              </span>
            </footer>
          </div>
        </CourseColorProvider>
      </body>
    </html>
  );
}
