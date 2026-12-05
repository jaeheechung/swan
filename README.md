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

## 지금 상태
기본 설정(`LLM_PROVIDER=mock`, 키 불필요)에서도 **S01 과목·외부 AI 텍스트 입력 → 계획 생성 → S02 시각별 스케줄 → S04 타이머 → 수행률·메모 → 잔여율 갱신 → 자동 재계획 → S03 전체 과업**이 브라우저에서 끝까지 돕니다.
`LLM_PROVIDER=gemini`로 바꾸면 학습 자료(외부 AI 아웃풋·실라버스) 해석을 Gemini로 합니다. Google 로그인, Google 캘린더 일정 읽기(바쁜 시간 반영), 사용자 테스트 운영 도구(`pnpm --filter @swan/web beta`, [배포 문서](docs/04-deploy.md) 7절)도 들어와 있고, 스케줄러 정책과 화면 디자인은 계속 다듬는 중입니다. 파트별 할 일은 코드의 `TODO(LLM 파트)` 등으로 표시돼 있습니다 ([진행 상태](docs/01-implementation-plan.md#현재-진행-상태-뼈대-완료)).

## 처음 합류했다면
기획은 첫 회의 초안을 바탕으로 하고 있어 개발하면서 계속 다듬습니다. 지금 코드와 문서는 확정본이 아니라 출발점입니다.

**1. 실행해 보기** — 위 [빠른 시작](#빠른-시작)대로 띄우고 http://localhost:3000 에서 한 바퀴 돌려 봅니다. 설치가 처음이면 [개발 환경 구축](docs/02-dev-environment.md)부터.

**2. 읽을 것 (이 순서로)**
1. [AGENTS.md](AGENTS.md) — 꼭 지켜야 할 규칙 (짧음)
2. [CONTRIBUTING.md](CONTRIBUTING.md) — 브랜치·PR·이슈 규칙
3. [제품 명세](docs/spec/SWAN-spec.md) — 자기 파트 기능은 §4, 확인 사례는 §10.2, 미정 사항은 §11
4. [구현 방향](docs/01-implementation-plan.md) — 현재 진행 상태, 임시로 정해 둔 값(구현 가정) 목록

**3. 자기 파트 찾기**
| 파트 | 폴더 | 코드에서 남은 일 찾기 |
| --- | --- | --- |
| 프론트 | `apps/web/app`의 화면·컴포넌트, `apps/web/lib/client` | `grep -rn "TODO(프론트 파트)" apps packages` |
| 백엔드 | `apps/web/app/api`, `apps/web/lib/server`, `packages/db` | `grep -rn "TODO(백엔드 파트)" apps packages` |
| LLM | `packages/agent` | `grep -rn "TODO(LLM 파트)" apps packages` |
| 스케줄러 | `packages/scheduler` | `grep -rn "TODO(스케줄러 파트)" apps packages` |

명세가 미정이라 임시로 정해 둔 값은 `grep -rn "구현 가정" apps packages`로 찾습니다.
`packages/contracts`(공통 스키마)는 4개 파트 합의로만 바꾸고, 그런 PR은 제목에 `[contract]`를 붙입니다.

**4. 작업 흐름**
- `main`에서 브랜치 → 작업 → `pnpm check` 통과 → PR → 리뷰 1명 승인 후 머지. `main`에 직접 push하지 않습니다.
- 커밋 메시지: `feat(web): ...`, `fix(scheduler): ...` ([규칙](CONTRIBUTING.md#커밋-메시지-conventional-commits))
- 명세에 없는 값을 임시로 정했으면 코드에 `// 구현 가정:` 주석을 남기고, 팀이 정해야 할 일이면 `[결정]` 이슈로 올립니다.
- 할 일·버그·결정은 [Issues](https://github.com/jaeheechung/swan/issues)와 [개발 보드](https://github.com/users/jaeheechung/projects/2)에서 봅니다. 세부 작업은 진행하면서 필요할 때 이슈로 만들고, PR 본문에 `closes #번호`를 적습니다.
- AI 코딩 도구를 써도 됩니다(`AGENTS.md`를 자동으로 읽음). PR diff는 사람이 직접 확인합니다.
- `.env`·API 키는 커밋하지 않습니다.

## 기술 스택
TypeScript · Next.js 16 (App Router) · pnpm 모노레포 · zod · Prisma 7 + Postgres 17 · vitest · Vercel(서울) 배포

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
- **[팀원 온보딩](docs/03-team-onboarding.md)** — 처음 합류했다면 여기부터: 설치 요약, 로컬 점검 체크리스트, 진행 상황, 파트별 시작점
- [제품 명세](docs/spec/SWAN-spec.md)
- [구현 방향](docs/01-implementation-plan.md)
- [개발 환경 구축](docs/02-dev-environment.md) — Docker·로컬 DB 명령 포함
- [배포](docs/04-deploy.md) — Vercel·Supabase 연결 순서, 릴리스(main → release), 백업, 환경변수
- [협업 규칙](CONTRIBUTING.md) · [에이전트 지침](AGENTS.md)
