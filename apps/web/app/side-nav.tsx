"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";

const NAV = [
  { href: "/plan/new", label: "계획 만들기", code: "S01" },
  { href: "/schedule", label: "스케줄", code: "S02" },
  { href: "/tasks", label: "전체 과업", code: "S03" },
];

export default function SideNav() {
  const pathname = usePathname();
  // S04(/run)는 스케줄에서 들어가므로 스케줄을 활성으로 표시
  const current = pathname.startsWith("/run") ? "/schedule" : pathname;
  return (
    <nav style={{ display: "contents" }}>
      {NAV.map((n) => (
        <Link key={n.href} href={n.href} className={`nav-link${current.startsWith(n.href) ? " active" : ""}`}>
          {n.label}
          <span className="nav-code">{n.code}</span>
        </Link>
      ))}
    </nav>
  );
}
