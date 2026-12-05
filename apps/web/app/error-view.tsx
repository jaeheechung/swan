"use client";
// 오류 화면 공통 본문 (#282). app/error.tsx(레이아웃 안)와 app/global-error.tsx(레이아웃까지 깨졌을 때)가 함께 씀
import { useRouter } from "next/navigation";
import { startTransition } from "react";
import { Stone } from "./stone";

/**
 * Next가 서버 오류에 붙이는 digest를 오류 번호로 보여 줌. 같은 값이 서버 로그·server_error 표에 남음
 * (instrumentation.ts → lib/server/error-log.ts의 logRenderError). 브라우저에서 난 오류에는 digest가 없음
 */
export function ErrorView({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const router = useRouter();
  const ref = error.digest;
  // 서버 컴포넌트 오류는 reset만으로는 다시 그리지 않으므로 서버 데이터도 다시 받아 옴
  const retry = () =>
    startTransition(() => {
      router.refresh();
      reset();
    });
  return (
    <div className="page">
      <div className="empty" role="alert">
        <Stone seed="error-page" size={44} fill={0} />
        <strong>화면을 보여 드리지 못했어요</strong>
        <p>잠깐 문제가 생겼어요. 다시 시도해 보고, 계속되면 SWAN 팀에 알려 주세요.</p>
        {ref && <p className="small">오류 번호 <span className="num">{ref}</span></p>}
        <div className="row error-actions">
          <button type="button" className="primary" onClick={retry}>다시 시도</button>
          {/* 오류 상태에서 클라이언트 라우팅이 막혀 있을 수 있어 일반 링크로 새로 불러옴 */}
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- 위와 같은 이유로 의도적으로 전체 새로고침 */}
          <a className="btn" href="/">처음으로</a>
        </div>
      </div>
    </div>
  );
}
