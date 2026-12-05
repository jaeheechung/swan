"use client";
// 위쪽 머리글 (시안 공통): 왼쪽 SWAN 로고(누르면 홈 = 오늘 목록)·오늘 날짜·시각과 과목별 시험 D-day, 오른쪽 화면 탭
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { useCourseColors } from "./course-colors";
import { api } from "@/lib/client/api";
import { isPublicPage } from "@/lib/shared/auth-rules";
import { formatDateLong, formatDday, formatTime, kstDateKey } from "@/lib/client/format";

const NAV = [
  { href: "/plan/new", label: "계획" },
  { href: "/schedule", label: "스케줄" },
  { href: "/weeks", label: "전체 일정" },
  { href: "/tasks", label: "전체 과업" },
];

export default function SideNav() {
  const pathname = usePathname();
  const [now, setNow] = useState<Date | null>(null);
  const { courses, color: courseColor } = useCourseColors();
  /** 로그인한 이메일 (#87). 로컬 개발에서 로그인하지 않았으면 null = 데모 사용자 */
  const [user, setUser] = useState<string | null>(null);
  useEffect(() => {
    if (isPublicPage(pathname)) return;
    api<{ user: { email: string } | null }>("/api/auth/me").then((r) => setUser(r.user?.email ?? null)).catch(() => undefined);
  }, [pathname]);
  const logout = async () => {
    await api("/api/auth/logout", { method: "POST" }).catch(() => undefined);
    window.location.replace("/login");
  };

  useEffect(() => {
    setNow(new Date());
    const t = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(t);
  }, []);

  // 홈(/)은 로고로 가므로 탭에 없음. S04(/run)는 주로 홈의 오늘 목록에서 들어가므로 탭을 켜지 않음
  const current = pathname;
  const todayKey = now ? kstDateKey(now.toISOString()) : null;

  // 로그인 전에 보는 화면(로그인·소개·개인정보처리방침)은 자기 머리글을 씀
  if (isPublicPage(pathname)) return null;
  return (
    <header className="topbar">
      <Link href="/" className="logo" aria-label="SWAN 홈 (오늘)">
        {/* eslint-disable-next-line @next/next/no-img-element -- 작은 정적 SVG라 next/image 최적화가 필요 없음 */}
        <img src="/swan-logo-stones-transparent.svg" alt="" className="logo-swan" width={164} height={130} />
        {/* eslint-disable-next-line @next/next/no-img-element -- 위와 같음 */}
        <img src="/swan-wordmark-brush.svg" alt="SWAN" className="logo-word" width={247} height={68} />
      </Link>
      <div className="topbar-date">
        <span className="today">
          {now ? formatDateLong(now) : "SWAN"}
          {now && <span className="clock num">{formatTime(now.toISOString())}</span>}
        </span>
        {todayKey && courses.length > 0 && (
          <div className="ddays">
            {courses.map((c, i) => (
              <span key={c.course_id} className="dday">
                {i > 0 && <span className="sep">·</span>}
                <span className="dot" style={{ background: courseColor(c.course_id) }} />
                {c.name} {formatDday(todayKey, c.exam_date)}
              </span>
            ))}
          </div>
        )}
      </div>
      <nav className="topnav" aria-label="주요 화면">
        {NAV.map((n) => (
          <Link key={n.href} href={n.href} className={`nav-link${current.startsWith(n.href) ? " active" : ""}`}>
            {n.label}
          </Link>
        ))}
      </nav>
      {user && (
        <span className="account small">
          <span className="muted account-id" title={user}>{user}</span>
          <button type="button" className="ghost small" onClick={() => void logout()}>로그아웃</button>
        </span>
      )}
    </header>
  );
}
