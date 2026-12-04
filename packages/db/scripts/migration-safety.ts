/**
 * 마이그레이션 SQL에서 배포 중 오류나 데이터 손실을 일으키는 문장을 찾습니다 (#236).
 *
 * 운영 배포는 마이그레이션을 먼저 적용하고 새 버전으로 전환하므로, 그 사이와 롤백 뒤에는 이전 코드가 새 스키마로 돕니다.
 * 그래서 이전 코드가 쓰던 것을 없애거나 바꾸는 문장을 막습니다. SQL 파서가 아니라 정규식이라 놓치는 문장이 있을 수 있습니다.
 */

/** 의도한 변경이면 마이그레이션 파일에 이 주석과 이유를 적습니다: -- allow-unsafe-migration: 이유 */
const ALLOW = /^[ \t]*--[ \t]*allow-unsafe-migration:[ \t]*\S/m;

const RULES: [RegExp, string][] = [
  [/\bDROP\s+(TABLE|COLUMN|TYPE|SCHEMA)\b/i, "테이블·열·타입 삭제"],
  // ALTER TABLE ... DROP "열" (COLUMN 생략형)
  [/^ALTER\s+TABLE\b.*\bDROP\s+(IF\s+EXISTS\s+)?"/is, "열 삭제"],
  [/\bRENAME\b/i, "이름 변경"],
  [/\bTRUNCATE\b|\bDELETE\s+FROM\b/i, "데이터 삭제"],
  [/\bALTER\s+(COLUMN\s+)?("[^"]+"|\w+)\s+(SET\s+DATA\s+)?TYPE\b/i, "열 형식 변경"],
  [/\bSET\s+NOT\s+NULL\b/i, "기존 열을 필수로 변경"],
];

/** 막아야 할 문장 목록 (없으면 빈 배열) */
export function unsafeStatements(sql: string): string[] {
  if (ALLOW.test(sql)) return [];
  const statements = sql
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/--.*$/gm, "")
    .split(";")
    .map((s) => s.trim().replace(/\s+/g, " "))
    .filter(Boolean);

  return statements.flatMap((s) => {
    const reasons = RULES.filter(([pattern]) => pattern.test(s)).map(([, reason]) => reason);
    // 한 ALTER TABLE에 변경이 여러 개일 수 있어 하나씩 확인
    const added = /^ALTER TABLE\b/i.test(s) ? s.split(/,\s*(?=(?:ADD|ALTER|DROP)\b)/i).filter((c) => /\bADD COLUMN\b/i.test(c)) : [];
    if (added.some((c) => /\bNOT NULL\b/i.test(c) && !/\bDEFAULT\b|\bGENERATED\b/i.test(c))) reasons.push("기본값 없는 필수 열 추가");
    return reasons.length ? [`${[...new Set(reasons)].join(", ")}: ${s.slice(0, 160)}`] : [];
  });
}

export interface MigrationChange {
  /** git diff --name-status의 상태: A(추가) | M(수정) */
  status: "A" | "M";
  file: string;
  sql: string;
}

/**
 * PR에서 바뀐 마이그레이션 파일마다 문제를 찾습니다.
 * 이미 머지된 파일을 고치면 prisma migrate deploy는 적용된 이름만 보고 건너뛰어 운영 DB에 반영되지 않으므로(오류도 없음) 막습니다.
 */
export function migrationProblems(changes: MigrationChange[]): string[] {
  return changes.flatMap(({ status, file, sql }) =>
    status === "M"
      ? [`${file}\n  이미 머지된 마이그레이션을 고쳤습니다. 적용된 DB에는 반영되지 않으니 새 마이그레이션으로 추가하세요`]
      : unsafeStatements(sql).map((problem) => `${file}\n  ${problem}`),
  );
}
