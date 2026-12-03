#!/usr/bin/env bash
# Vercel 빌드 명령 (apps/web/vercel.json의 buildCommand, apps/web에서 실행). 설명: docs/04-deploy.md
#
# 운영 배포는 "앱 빌드 → DB 마이그레이션 → (Vercel이) 새 버전으로 전환" 순서입니다.
# - 빌드가 실패하면 DB를 건드리지 않습니다. 마이그레이션이 실패하면 배포도 실패합니다.
# - 마이그레이션 뒤 전환까지는 이전 버전이 새 스키마로 돕니다 → 삭제·이름 변경 금지 (packages/db/scripts/check-migrations.ts)
# 운영이 아닌 빌드(Preview)는 DB를 건드리지 않습니다.
set -euo pipefail

# 값이 없으면 운영인지 알 수 없어, 마이그레이션을 조용히 건너뛰는 대신 멈춥니다.
if [ -z "${VERCEL_ENV:-}" ]; then
  echo "VERCEL_ENV가 없습니다. Vercel 프로젝트의 Environment Variables에서 시스템 환경변수 사용을 켜세요." >&2
  exit 1
fi

if [ "$VERCEL_ENV" = "production" ]; then
  for name in DATABASE_URL DIRECT_URL; do
    if [ -z "${!name:-}" ]; then
      echo "운영 배포에 $name 이 없습니다. Vercel 환경변수(Production)를 확인하세요 (docs/04-deploy.md 8절)." >&2
      exit 1
    fi
  done
fi

pnpm run build

if [ "$VERCEL_ENV" = "production" ]; then
  pnpm --filter @swan/db migrate:deploy
fi
