"use client";
// 과목 돌 색: 과목 등록 순서대로 팔레트를 돌려 써서 과목끼리 색이 겹치지 않게 함 (6과목까지)
// 과목 목록을 아직 못 읽었으면 과목 ID 해시 색(courseColor)을 씀
import type { Course } from "@swan/contracts";
import { usePathname } from "next/navigation";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { api } from "@/lib/client/api";
import { COURSE_COLORS, courseColor } from "@/lib/client/format";
import { isPublicPage } from "@/lib/shared/auth-rules";
import { formatExamTimes, toExamTimes } from "@/lib/shared/exam-time";

interface CourseColors {
  courses: Course[];
  color: (courseId: string) => string;
  /** 시험 시각 표시 "13:45–15:15" (#146). 적지 않았으면 "" */
  examTime: (courseId: string) => string;
  /** 과목을 추가·삭제한 뒤 다시 읽기 */
  refresh: () => void;
}

const Ctx = createContext<CourseColors>({ courses: [], color: courseColor, examTime: () => "", refresh: () => undefined });

export function CourseColorProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [courses, setCourses] = useState<Course[]>([]);
  const [times, setTimes] = useState<Record<string, string>>({});
  const refresh = useCallback(() => {
    if (isPublicPage(window.location.pathname)) return; // 로그인 전에 보는 화면에는 과목이 없음 (#87)
    api<{ courses: Course[]; exam_start_at: Record<string, string>; exam_end_at: Record<string, string> }>("/api/courses")
      .then((r) => {
        setCourses(r.courses);
        setTimes(Object.fromEntries(r.courses.map((c) => [c.course_id, formatExamTimes(toExamTimes(r.exam_start_at[c.course_id], r.exam_end_at[c.course_id]))])));
      })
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
      examTime: (id) => times[id] ?? "",
      refresh,
    };
  }, [courses, times, refresh]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export const useCourseColors = () => useContext(Ctx);
/** (courseId) => 과목 돌 색 */
export const useCourseColor = () => useContext(Ctx).color;
