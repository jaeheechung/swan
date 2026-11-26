"use client";
// 위쪽 머리글 (시안 공통): 왼쪽 오늘 날짜·시각과 과목별 시험 D-day, 오른쪽 화면 탭
import type { Course } from "@swan/contracts";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { api } from "@/lib/client/api";
import { courseColor, formatDateLong, formatDday, formatTime, kstDateKey } from "@/lib/client/format";

const NAV = [
  { href: "/plan/new", label: "계획" },
  { href: "/schedule", label: "스케줄" },
  { href: "/tasks", label: "전체 과업" },
];

export default function SideNav() {
  const pathname = usePathname();
  const [now, setNow] = useState<Date | null>(null);
  const [courses, setCourses] = useState<Course[]>([]);

  useEffect(() => {
    setNow(new Date());
    const t = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(t);
  }, []);

  // 화면을 옮길 때마다 과목을 다시 읽음 (계획 화면에서 과목을 추가하면 바로 반영)
  useEffect(() => {
    api<{ courses: Course[] }>("/api/courses")
      .then((r) => setCourses(r.courses))
      .catch(() => setCourses([]));
  }, [pathname]);

  // S04(/run)는 스케줄에서 들어가므로 스케줄을 활성으로 표시
  const current = pathname.startsWith("/run") ? "/schedule" : pathname;
  const todayKey = now ? kstDateKey(now.toISOString()) : null;

  return (
    <header className="topbar">
      <div className="topbar-date">
        <Link href="/" className="today">
          {now ? formatDateLong(now) : "SWAN"}
          {now && <span className="clock num">{formatTime(now.toISOString())}</span>}
        </Link>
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
    </header>
  );
}
