/** 매주 수업(#209) → 날짜 구간 펼치기 (한국 시간) */
import { describe, expect, it } from "vitest";
import { classBusyForPlanning, classEndDates, courseNameKey, exclusionKey, expandClasses, matchCourse, type WeeklyClass } from "./class-schedule";

const MON_FIN: WeeklyClass = { slot_id: "c1", name: "금융공학", place: "302호", weekday: 1, start_minute: 660, end_minute: 735 };
const WED_FIN: WeeklyClass = { ...MON_FIN, slot_id: "c2", weekday: 3 };

describe("expandClasses", () => {
  it("2026-11-30(월)~12-09(수): 월·수 수업을 한국 시각으로 펼친다", () => {
    const out = expandClasses([WED_FIN, MON_FIN], "2026-11-30", "2026-12-09");
    expect(out.map((o) => o.date)).toEqual(["2026-11-30", "2026-12-02", "2026-12-07", "2026-12-09"]);
    expect(out[0]).toMatchObject({ slot_id: "c1", start: "2026-11-30T02:00:00.000Z", end: "2026-11-30T03:15:00.000Z" });
  });

  it("날짜별로 지운 수업은 그날만 빠진다 (다음 주 같은 요일은 그대로)", () => {
    const out = expandClasses([WED_FIN], "2026-11-30", "2026-12-13", new Set([exclusionKey("c2", "2026-12-02")]));
    expect(out.map((o) => o.date)).toEqual(["2026-12-09"]);
  });

  it("범위가 뒤집혔거나 수업이 없으면 빈 배열", () => {
    expect(expandClasses([MON_FIN], "2026-12-10", "2026-12-01")).toEqual([]);
    expect(expandClasses([], "2026-12-01", "2026-12-10")).toEqual([]);
  });
});

describe("classBusyForPlanning", () => {
  it("어제부터 마지막 시험일까지", () => {
    const out = classBusyForPlanning([MON_FIN], "2026-12-01T03:00:00Z", [{ name: "선형대수", exam_date: "2026-12-14" }, { name: "통계학", exam_date: "2026-12-08" }]);
    expect(out.map((o) => o.date)).toEqual(["2026-11-30", "2026-12-07", "2026-12-14"]);
  });
  it("과목이 없으면 오늘부터 2주", () => {
    const out = classBusyForPlanning([MON_FIN], "2026-11-30T00:00:00Z", []);
    expect(out.map((o) => o.date)).toEqual(["2026-11-30", "2026-12-07", "2026-12-14"]);
  });
});

describe("수업 ↔ 과목 이름 연결과 시험일부터 수업 지우기 (#231)", () => {
  const courses = [
    { name: "금융공학", exam_date: "2026-12-21" },
    { name: "인공지능", exam_date: "2026-12-21" },
    { name: "인지신경과학", exam_date: "2026-12-22" },
    { name: "품질경영", exam_date: "2026-12-23" },
  ];

  it("이름 키: 머리말(특강:)·괄호 덧말·분반·공백·문장부호를 뺀다", () => {
    expect(courseNameKey("특강: 인지신경과학")).toBe("인지신경과학");
    expect(courseNameKey("[특강] 인지신경과학")).toBe("인지신경과학");
    expect(courseNameKey("인공지능(영어강의) 01분반")).toBe("인공지능");
    expect(courseNameKey(" Financial Engineering - 02 ")).toBe("financialengineering");
    // 구분자 없는 머리말 단어는 이름의 일부 (#246 리뷰)
    expect(courseNameKey("세미나실습")).toBe("세미나실습");
    expect(courseNameKey("(특강) 인지신경과학")).toBe("인지신경과학");
    expect(courseNameKey("일반물리학(1)")).toBe("일반물리학1");
    expect(courseNameKey("선형대수(II)")).toBe("선형대수ii");
  });

  it("에브리타임 이름 \"금융공학개론\"·\"특강: 인지신경과학\"은 SWAN 과목과 이어지고, \"중급영작문\"은 이어지지 않는다", () => {
    expect(matchCourse("금융공학개론", courses)?.name).toBe("금융공학");
    expect(matchCourse("특강: 인지신경과학", courses)?.name).toBe("인지신경과학");
    expect(matchCourse("인공지능", courses)?.name).toBe("인공지능");
    expect(matchCourse("중급영작문", courses)).toBeNull();
    // 한 글자 키는 포함 비교로 잇지 않음 (오연결 방지)
    expect(matchCourse("법", [{ name: "법학개론", exam_date: "2026-12-20" }])).toBeNull();
    // 가운데·뒤쪽 포함이나 너무 짧은 앞부분은 잇지 않음 (#246 리뷰 — 오연결 방지)
    expect(matchCourse("국제경제학", [{ name: "경제학", exam_date: "2026-12-20" }])).toBeNull();
    expect(matchCourse("노동경제학", [{ name: "경제학", exam_date: "2026-12-20" }])).toBeNull();
    expect(matchCourse("Philosophy", [{ name: "OS", exam_date: "2026-12-20" }])).toBeNull();
    expect(matchCourse("경영과학원론", [{ name: "경영", exam_date: "2026-12-20" }])).toBeNull();
    expect(matchCourse("인지신경과학", [{ name: "신경과학", exam_date: "2026-12-20" }])).toBeNull();
    // 단계 번호가 다른 과목은 다른 과목
    expect(matchCourse("일반물리학(2)", [{ name: "일반물리학(1)", exam_date: "2026-12-20" }])).toBeNull();
    expect(matchCourse("일반물리학(1)", [{ name: "일반물리학 1", exam_date: "2026-12-20" }])?.name).toBe("일반물리학 1");
    // 여러 과목이 맞으면 더 많이 겹치는 과목
    expect(matchCourse("금융공학개론", [{ name: "금융", exam_date: "2026-12-01" }, { name: "금융공학", exam_date: "2026-12-21" }])?.exam_date).toBe("2026-12-21");
  });

  const FIN: WeeklyClass = { slot_id: "fin", name: "금융공학개론", place: null, weekday: 1, start_minute: 600, end_minute: 675 }; // 월
  const NEURO: WeeklyClass = { slot_id: "neuro", name: "특강: 인지신경과학", place: null, weekday: 2, start_minute: 600, end_minute: 675 }; // 화
  const WRITING: WeeklyClass = { slot_id: "eng", name: "중급영작문", place: null, weekday: 1, start_minute: 780, end_minute: 855 }; // 월

  it("금융공학 시험일 12/21(월) 당일부터 금융공학개론 수업이 빠지고, 시험 전날까지는 그대로다. 이어지지 않은 수업은 변화 없음", () => {
    const end = classEndDates([FIN, NEURO, WRITING], courses);
    expect(Object.fromEntries(end)).toEqual({ fin: "2026-12-21", neuro: "2026-12-22" });
    const out = expandClasses([FIN, NEURO, WRITING], "2026-12-14", "2026-12-29", new Set(), end);
    expect(out.filter((o) => o.slot_id === "fin").map((o) => o.date)).toEqual(["2026-12-14"]);
    expect(out.filter((o) => o.slot_id === "neuro").map((o) => o.date)).toEqual(["2026-12-15"]); // 12/22(화) 시험 당일부터 빠짐
    expect(out.filter((o) => o.slot_id === "eng").map((o) => o.date)).toEqual(["2026-12-14", "2026-12-21", "2026-12-28"]);
  });

  it("재계획 입력: 시험이 끝난 과목의 수업 시간은 바쁜 시간이 아니다", () => {
    const out = classBusyForPlanning([FIN, WRITING], "2026-12-15T00:00:00Z", courses);
    expect(out.map((o) => `${o.slot_id}@${o.date}`)).toEqual(["fin@2026-12-14", "eng@2026-12-14", "eng@2026-12-21"]); // 12/21 금융공학개론 없음
  });
});
