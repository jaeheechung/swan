"use client";
// 화면에서 처리하지 못한 오류가 나면 Next 기본 화면 대신 보여 줌 (#282). 레이아웃(메뉴·바닥글)은 그대로 남음
import { ErrorView } from "./error-view";

export default function Error({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return <ErrorView error={error} reset={reset} />;
}
