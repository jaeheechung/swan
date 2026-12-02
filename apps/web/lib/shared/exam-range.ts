/**
 * 시험일로 받을 수 있는 범위 (#233). 순수 계산.
 * 요일별 가용시간을 마지막 시험일까지 펼치므로, 오타로 먼 미래 시험일 하나가 들어가면 일정 조회·재계획이 마비됨.
 * 구현 가정(§11 입력 상한 미정): 오늘(한국 날짜) 기준 5년 전 ~ 2년 뒤 (지난 날짜는 펼치지 않아 부담이 없으므로 넉넉히). 공통 계약(IsoDate)은 형식만 보므로 저장 직전에 확인.
 */
import { z } from "zod";
import { addDays, kstDate } from "./class-schedule";

export function examDateRange(now: Date = new Date()): { min: string; max: string } {
  const today = kstDate(now.getTime());
  return { min: addDays(today, -5 * 365), max: addDays(today, 730) };
}

/** 범위를 벗어났으면 안내 문구, 아니면 null */
export function examDateProblem(examDate: string, now: Date = new Date()): string | null {
  const { min, max } = examDateRange(now);
  return examDate < min || examDate > max ? `시험일은 ${min}부터 ${max} 사이여야 합니다` : null;
}

/** 시험일이 범위 밖이면 저장 전에 400 VALIDATION. 보내지 않았거나 형식이 틀린 값은 저장소 검증에 맡김 */
export function assertExamDateInRange(examDate: string | undefined, now: Date): void {
  const message = examDate !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(examDate) ? examDateProblem(examDate, now) : null;
  if (message) throw new z.ZodError([{ code: "custom", path: ["exam_date"], message, input: examDate }]);
}
