# SWAN — Study With AI Navigator

시험을 앞둔 대학생의 여러 과목 학습을 **계획 생성 → 실제 수행 → 수행량·시간 기록 → 잔여 계획 조정**으로 연결하는 웹 서비스 (POSTECH UGRP).

## 빠른 시작
```bash
# 사전 준비: Node 22+, pnpm, Docker Desktop (docs/02-dev-environment.md 참고)
pnpm install
cp .env.example .env   # 저장소 루트에 하나만 둡니다
pnpm db:up             # 로컬 Postgres 17 (Docker, 포트 5433)
pnpm db:migrate        # 마이그레이션 적용
pnpm db:seed           # 예시 데이터 (금융공학·선형대수)
pnpm dev               # http://localhost:3000
pnpm check             # 타입체크 + 테스트
```

## 구조
```
apps/web              Next.js (화면 S01~S04 + API 라우트)
packages/contracts    공통 확정 스키마 Data 2·3·4·7 (zod) + 수행률→잔여율 규칙
packages/agent        서비스 LLM: 외부 AI 텍스트 해석 · 블록 구성 · 추가 요청
packages/scheduler    코드 스케줄러: 시간 배치 · 재배정 · 보류 후보
packages/db           Prisma 스키마·마이그레이션 · 저장소 계층 (DB ↔ 공통 타입)
docs/                 명세 · 구현 계획 · 환경 구축
```

## 문서
- [제품 명세](docs/spec/SWAN-spec.md)
- [구현 방향](docs/01-implementation-plan.md)
- [개발 환경 구축](docs/02-dev-environment.md)
- [협업 규칙](CONTRIBUTING.md) · [에이전트 지침](AGENTS.md)
