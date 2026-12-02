/**
 * Prisma 스키마 ↔ 공통 확정 스키마(zod, Data 2·3·4·7) 일치 검사. DB 없이 실행됩니다.
 * 이 테스트가 깨지면 한쪽만 바뀐 것입니다. 공통 스키마 변경은 팀 합의가 먼저입니다.
 */
import { readFileSync } from "node:fs";
import * as C from "@swan/contracts";
import { describe, expect, it } from "vitest";
import { $Enums, Prisma } from "./generated/prisma/client";

const keys = (o: object) => Object.keys(o).sort();
const without = (list: string[], ...drop: string[]) => list.filter((k) => !drop.includes(k)).sort();

describe("enum 일치", () => {
  it.each([
    ["PriorityLevel", $Enums.PriorityLevel, C.PriorityLevel.options],
    ["Activity", $Enums.Activity, C.Activity.options],
    ["Tier", $Enums.Tier, C.Tier.options],
    ["ScopeKind", $Enums.ScopeKind, C.ScopeRef.shape.kind.options],
  ])("%s", (_, prismaEnum, zodOptions) => {
    expect(keys(prismaEnum)).toEqual([...zodOptions].sort());
  });
});

describe("필드 일치 (DB 전용 열은 명시적으로만 허용)", () => {
  it("2번 Course", () => {
    // exam_start_at·exam_end_at: 시험 시작·종료 시각 (#146, DB 전용 · 공통 Course에는 없음)
    expect(without(keys(Prisma.CourseScalarFieldEnum), "owner_id", "created_at", "exam_end_at", "exam_start_at")).toEqual(keys(C.Course.shape));
  });

  it("3번 Chapter / StudyUnit", () => {
    expect(without(keys(Prisma.ChapterScalarFieldEnum), "created_at")).toEqual(keys(C.Chapter.shape));
    expect(keys(Prisma.StudyUnitScalarFieldEnum)).toEqual(keys(C.StudyUnit.shape));
  });

  it("U5 제외 필드는 DB에도 없음", () => {
    for (const f of ["priority_level", "prior_studied", "prior_studied_on"]) {
      expect(keys(Prisma.StudyUnitScalarFieldEnum)).not.toContain(f);
    }
  });

  it("4번 ProblemSet / QuestionItem (unit_ids는 순서 보존 하위 테이블)", () => {
    expect(without(keys(Prisma.ProblemSetScalarFieldEnum), "created_at")).toEqual(keys(C.ProblemSet.shape));
    expect(keys(Prisma.QuestionItemScalarFieldEnum)).toEqual(without(keys(C.QuestionItem.shape), "unit_ids"));
    expect(keys(Prisma.QuestionItemUnitScalarFieldEnum)).toEqual(["position", "question_id", "unit_id"]);
  });

  it("7번 Task / TaskItem (required_unit_ids·items는 하위 테이블, scope_ref는 kind·id 두 열)", () => {
    expect(without(keys(Prisma.TaskScalarFieldEnum), "created_at")).toEqual(without(keys(C.Task.shape), "required_unit_ids", "items"));
    expect(keys(Prisma.TaskRequiredUnitScalarFieldEnum)).toEqual(["position", "task_id", "unit_id"]);
    expect(keys(Prisma.TaskItemScalarFieldEnum)).toEqual(
      [...without(keys(C.TaskItem.shape), "scope_ref"), "scope_kind", "scope_id"].sort(),
    );
  });

  it("remaining_percent 저장 정밀도 = applyProgress 정밀도 (소수 4자리)", () => {
    const schema = readFileSync(new URL("../prisma/schema.prisma", import.meta.url), "utf8");
    const scales = [...schema.matchAll(/(remaining_percent|remaining_before|remaining_after)\s+Decimal.*@db\.Decimal\(\d+,\s*(\d+)\)/g)];
    expect(scales.map((m) => m[1])).toEqual(["remaining_percent", "remaining_before", "remaining_after"]);
    for (const m of scales) expect(Number(m[2])).toBe(C.PRECISION_DECIMALS);
  });
});
