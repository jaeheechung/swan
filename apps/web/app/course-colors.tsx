"use client";
// 과목 돌 색: 과목 등록 순서대로 팔레트를 돌려 써서 과목끼리 색이 겹치지 않게 함 (6과목까지)
// 과목 목록을 아직 못 읽었으면 과목 ID 해시 색(courseColor)을 씀
import type { Course } from "@swan/contracts";
import { usePathname } from "next/navigation";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { api } from "@/lib/client/api";
import { COURSE_COLORS, courseColor } from "@/lib/client/format";

interface CourseColors {
  courses: Course[];
  color: (courseId: string) => string;
  /** 과목을 추가·삭제한 뒤 다시 읽기 */
  refresh: () => void;
}

const Ctx = createContext<CourseColors>({ courses: [], color: courseColor, refresh: () => undefined });

export function CourseColorProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [courses, setCourses] = useState<Course[]>([]);
  const refresh = useCallback(() => {
    if (window.location.pathname === "/login") return; // 로그인 전에는 과목이 없음 (#87)
    api<{ courses: Course[] }>("/api/courses")
      .then((r) => setCourses(r.courses))
      .catch(() => setCourses([]));
  }, []);
  // 화면을 옮길 때마다 다시 읽음 (다른 화면에서 과목이 바뀌었을 수 있음)
  useEffect(refresh, [pathname, refresh]);
  const value = useMemo<CourseColors>(() => {
    const index = new Map(courses.map((c, i) => [c.course_id, i]));
    return {
      courses,
      color: (id) => {
        const i = index.get(id);
        return i === undefined ? courseColor(id) : COURSE_COLORS[i % COURSE_COLORS.length]!;
      },
      refresh,
    };
  }, [courses, refresh]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export const useCourseColors = () => useContext(Ctx);
/** (courseId) => 과목 돌 색 */
export const useCourseColor = () => useContext(Ctx).color;
