import { describe, expect, it } from "vitest";
import { migrationProblems, unsafeStatements } from "../scripts/migration-safety";

describe("마이그레이션 안전 검사 (#236)", () => {
  it.each([
    ['DROP TABLE "extra_request";', "테이블·열·타입 삭제"],
    ['ALTER TABLE "course" DROP COLUMN "name";', "테이블·열·타입 삭제"],
    ['ALTER TABLE "course" DROP "name";', "열 삭제"],
    ['ALTER TABLE "course" RENAME COLUMN "name" TO "title";', "이름 변경"],
    ['DELETE FROM "course";', "데이터 삭제"],
    ['ALTER TABLE "course" ALTER COLUMN "name" SET DATA TYPE VARCHAR(10);', "열 형식 변경"],
    ['ALTER TABLE "course" ALTER COLUMN "exam_end_at" SET NOT NULL;', "기존 열을 필수로 변경"],
    ['ALTER TABLE "course" ADD COLUMN "a" TEXT NOT NULL DEFAULT \'\',\nADD COLUMN "b" TEXT NOT NULL;', "기본값 없는 필수 열 추가"],
  ])("막음: %s", (sql, reason) => {
    expect(unsafeStatements(sql)).toEqual([expect.stringContaining(reason)]);
  });

  it.each([
    'CREATE TABLE "a" ("id" TEXT NOT NULL, CONSTRAINT "a_pkey" PRIMARY KEY ("id"));',
    'ALTER TABLE "course" ADD COLUMN     "exam_start_at" TIMESTAMPTZ(3);',
    'ALTER TABLE "course" ADD COLUMN "n" INTEGER NOT NULL DEFAULT 0;',
    'ALTER TABLE "course" ALTER COLUMN "name" DROP NOT NULL;',
    'ALTER TABLE "external_source" ADD COLUMN     "exam_scope" TEXT,\nALTER COLUMN "raw_text" DROP NOT NULL;',
    'ALTER TABLE "a" DROP CONSTRAINT "a_b_fkey";',
    'ALTER TABLE "a" ADD CONSTRAINT "f" FOREIGN KEY ("x") REFERENCES "b"("x") ON DELETE CASCADE ON UPDATE CASCADE;',
    '-- DROP TABLE "a";\n/* DROP TABLE "b"; */\nSELECT 1;',
  ])("통과: %s", (sql) => {
    expect(unsafeStatements(sql)).toEqual([]);
  });

  it("이유를 적은 예외 주석이 있으면 통과, 이유가 비면 막음", () => {
    expect(unsafeStatements('-- allow-unsafe-migration: 쓰는 코드 없음 (#1)\nDROP TABLE "a";')).toEqual([]);
    expect(unsafeStatements('-- allow-unsafe-migration:\nDROP TABLE "a";')).toHaveLength(1);
  });

  it("이미 머지된 마이그레이션을 고치면 내용과 상관없이 막음 (deploy가 건너뛰어 운영 DB에 반영되지 않음)", () => {
    const sql = 'ALTER TABLE "course" ADD COLUMN "a" TEXT;';
    expect(migrationProblems([{ status: "A", file: "new.sql", sql }])).toEqual([]);
    expect(migrationProblems([{ status: "M", file: "old.sql", sql: `-- allow-unsafe-migration: 이유\n${sql}` }])).toEqual([
      expect.stringContaining("이미 머지된"),
    ]);
  });

  it("이미 머지된 마이그레이션을 지우거나 이름을 바꾸면 막음 (#275)", () => {
    const sql = 'ALTER TABLE "course" ADD COLUMN "exam_start_at" TIMESTAMPTZ(3);';
    // 삭제
    expect(migrationProblems([{ status: "D", file: "20261203010000_course_exam_start/migration.sql", sql: "" }])).toEqual([
      expect.stringContaining("지웠거나 이름을 바꿨습니다"),
    ]);
    // 이름 변경 = 옛 이름 D + 새 이름 A (내용은 안전해도 막음)
    const renamed = migrationProblems([
      { status: "D", file: "20261203010000_course_exam_start/migration.sql", sql: "" },
      { status: "A", file: "20261203010001_course_exam_start/migration.sql", sql },
    ]);
    expect(renamed).toEqual([expect.stringContaining("20261203010000_course_exam_start")]);
  });
});
