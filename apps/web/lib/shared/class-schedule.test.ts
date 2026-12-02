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

  // 잘못 이으면 실제 수업 시간이 빈 시간이 되므로, 확실하지 않으면 잇지 않는다 (#246 리뷰 후속)
  it.each([
    ["강의 ↔ 실험", "일반화학실험", "일반화학"],
    ["강의 ↔ 실험", "화학실험", "화학"],
    ["강의 ↔ 실험 (괄호)", "일반화학(실험)", "일반화학"],
    ["강의 ↔ 실습", "통계학실습", "통계학"],
    ["강의 ↔ 연습", "미적분학 연습", "미적분학"],
    ["강의 ↔ 세미나", "세미나: 인공지능", "인공지능"],
    ["앞부분만 같은 과목", "인공지능과 윤리", "인공지능"],
    ["두 글자 과목", "경영통계", "경영"],
    ["두 글자 과목", "영어회화", "영어"],
    ["괄호 없는 단계", "일반물리학 I", "일반물리학 II"],
    ["괄호 없는 단계", "일반물리학 Ⅰ", "일반물리학 Ⅱ"],
    ["괄호 없는 단계", "Calculus I", "Calculus II"],
    ["괄호 없는 단계", "수학 1", "수학 10"],
    ["단계 있음 ↔ 없음", "일반물리학", "일반물리학 1"],
    ["-로 적은 단계", "일반물리학-1", "일반물리학-2"],
    ["-로 적은 과목 번호", "CS-101", "CS-102"],
    ["-로 적은 과목 번호", "CS-001", "CS-002"],
    ["붙여 쓴 번호와 분반", "일반물리학1 01분반", "일반물리학2 01분반"],
    ["괄호로 구분한 과목", "프로그래밍(C++)", "프로그래밍(Java)"],
    ["기호로 구분한 과목", "C++", "C"],
    ["기호로 구분한 과목", "C#", "C"],
    ["기호로 구분한 과목", "C++", "C#"],
    ["기호로 구분한 과목", "C++ 프로그래밍", "C 프로그래밍"],
    ["개론 뒤에 단계", "경제학원론 1", "경제학"],
    ["한 글자 과목", "법개론", "법"],
  ])("%s: \"%s\"와 \"%s\"는 어느 쪽이 수업이어도 이어지지 않는다", (_, a, b) => {
    expect(matchCourse(a, [{ name: b, exam_date: "2026-12-20" }])).toBeNull();
    expect(matchCourse(b, [{ name: a, exam_date: "2026-12-20" }])).toBeNull();
  });

  it.each([
    ["금융공학개론", "금융공학"],
    ["경제학원론", "경제학"],
    ["특강: 인지신경과학", "인지신경과학"],
    ["[특강] 인지신경과학", "인지신경과학"],
    ["인공지능(영어강의) 01분반", "인공지능"],
    ["인공지능 (02분반)", "인공지능"],
    ["일반화학실험-01", "일반화학 실험"],
    ["일반물리학1-01", "일반물리학 1"],
    ["Financial Engineering - 02", "Financial Engineering"],
    ["일반물리학(1)", "일반물리학 1"],
    ["일반물리학 Ⅱ", "일반물리학(II)"],
    ["C++ 프로그래밍", "c++프로그래밍"],
  ])("\"%s\"와 \"%s\"는 어느 쪽이 수업이어도 이어진다", (a, b) => {
    expect(matchCourse(a, [{ name: b, exam_date: "2026-12-20" }])?.name).toBe(b);
    expect(matchCourse(b, [{ name: a, exam_date: "2026-12-20" }])?.name).toBe(a);
  });

  it("맞는 과목이 여럿인데 시험일이 다르면 잇지 않고, 시험일이 같으면 잇는다", () => {
    const two = (d1: string, d2: string) => [{ name: "금융공학개론", exam_date: d1 }, { name: "금융공학원론", exam_date: d2 }];
    expect(matchCourse("금융공학", two("2026-12-14", "2026-12-21"))).toBeNull();
    expect(matchCourse("금융공학", two("2026-12-21", "2026-12-21"))?.exam_date).toBe("2026-12-21");
    // 키가 같은 과목이 있으면 "개론"만 다른 과목은 보지 않음
    expect(matchCourse("금융공학", [...two("2026-12-14", "2026-12-14"), { name: "금융공학", exam_date: "2026-12-21" }])?.name).toBe("금융공학");
  });

  it("시간표에 과목과 이름이 같은 수업이 따로 있으면 \"개론\"만 다른 수업은 잇지 않는다", () => {
    const slot = (slot_id: string, name: string): WeeklyClass => ({ slot_id, name, place: null, weekday: 1, start_minute: 600, end_minute: 675 });
    const end = classEndDates([slot("intro", "금융공학개론"), slot("main", "금융공학")], courses);
    expect(Object.fromEntries(end)).toEqual({ main: "2026-12-21" });
  });

  it("\"인공지능\"과 \"특강: 인공지능\"을 함께 들으면 과목과 머리말까지 같은 수업만 잇는다 (#252 리뷰)", () => {
    const slot = (slot_id: string, name: string): WeeklyClass => ({ slot_id, name, place: null, weekday: 1, start_minute: 600, end_minute: 675 });
    const both = [slot("special", "특강: 인공지능"), slot("main", "인공지능")];
    const main = { name: "인공지능", exam_date: "2026-12-14" };
    const special = { name: "[특강] 인공지능", exam_date: "2026-12-21" };
    expect(Object.fromEntries(classEndDates(both, [main]))).toEqual({ main: "2026-12-14" });
    expect(Object.fromEntries(classEndDates(both, [special]))).toEqual({ special: "2026-12-21" });
    expect(Object.fromEntries(classEndDates(both, [main, special]))).toEqual({ main: "2026-12-14", special: "2026-12-21" });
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

  it("재계획 입력: 강의 과목(일반화학) 시험일 뒤에도 실험 수업(일반화학실험) 시간은 바쁜 시간으로 남는다", () => {
    const lecture: WeeklyClass = { slot_id: "lecture", name: "일반화학", place: null, weekday: 1, start_minute: 600, end_minute: 675 }; // 월
    const lab: WeeklyClass = { slot_id: "lab", name: "일반화학실험", place: null, weekday: 3, start_minute: 840, end_minute: 1010 }; // 수
    const out = classBusyForPlanning([lecture, lab], "2026-12-08T00:00:00Z", [{ name: "일반화학", exam_date: "2026-12-14" }, { name: "선형대수", exam_date: "2026-12-23" }]);
    expect(out.map((o) => `${o.slot_id}@${o.date}`)).toEqual(["lecture@2026-12-07", "lab@2026-12-09", "lab@2026-12-16", "lab@2026-12-23"]);
  });

  it("재계획 입력: 시험이 끝난 과목의 수업 시간은 바쁜 시간이 아니다", () => {
    const out = classBusyForPlanning([FIN, WRITING], "2026-12-15T00:00:00Z", courses);
    expect(out.map((o) => `${o.slot_id}@${o.date}`)).toEqual(["fin@2026-12-14", "eng@2026-12-14", "eng@2026-12-21"]); // 12/21 금융공학개론 없음
  });
});
