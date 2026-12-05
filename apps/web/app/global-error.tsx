"use client";
// 루트 레이아웃까지 깨졌을 때의 오류 화면 (#282). 레이아웃을 대신하므로 html·body와 스타일을 직접 둠
import { ErrorView } from "./error-view";
import "./globals.css";

export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="ko">
      <body>
        <main className="content">
          <ErrorView error={error} reset={reset} />
        </main>
      </body>
    </html>
  );
}
