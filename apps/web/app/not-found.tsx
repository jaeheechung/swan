// 없는 주소·찾을 수 없는 항목 (#282). Next 기본 404 화면 대신 보여 줌
import type { Metadata } from "next";
import Link from "next/link";
import { Stone } from "./stone";

export const metadata: Metadata = { title: "찾을 수 없어요 — SWAN" };

export default function NotFound() {
  return (
    <div className="page">
      <div className="empty">
        <Stone seed="not-found-page" size={44} fill={0} />
        <strong>찾을 수 없는 화면이에요</strong>
        <p>주소가 바뀌었거나 지워진 항목일 수 있어요.</p>
        <div className="row error-actions">
          <Link className="btn primary" href="/">처음으로</Link>
        </div>
      </div>
    </div>
  );
}
