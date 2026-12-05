/**
 * 과목명 최대 길이 (#278) — 화면 입력의 maxLength용.
 * 서버 검증은 @swan/db의 COURSE_NAME_MAX(CourseCreate·CourseUpdate)가 하고, 클라이언트 컴포넌트는 Prisma를 끌어오는 @swan/db를 import할 수 없어 값을 따로 둠.
 * 두 값이 같은지는 course-name.test.ts가 확인.
 */
export const COURSE_NAME_MAX = 100;
