# 팀원 온보딩 — 설치 · 로컬 점검 · 현재 진행 상황

> 기준: 2026-11-19, `main` + `feat/web-interim-ui` 브랜치
> 처음 합류했다면 이 문서 → [개발 환경 구축](02-dev-environment.md) → [명세](spec/SWAN-spec.md) §3·§4·§8·§9 순서로 읽으면 됩니다.

## 1. 한 줄 요약
**가짜 AI 응답(mock)으로 "계획 → 스케줄 → 타이머 → 수행률 → 자동 재계획"이 브라우저에서 끝까지 돕니다.**
이제부터는 각 파트가 자기 폴더의 `TODO(…파트)`를 진짜 구현으로 바꾸는 단계(Phase 2)입니다.

## 2. 설치 (macOS, 약 20~30분)
자세한 설명은 [02-dev-environment.md](02-dev-environment.md)에 있습니다. 가장 빠른 방법:

```bash
gh repo clone <owner>/swan && cd swan
bash scripts/setup-mac.sh    # Homebrew·Node 22·pnpm 설치 → .env → DB 준비·시드 → pnpm check까지 자동
```
Docker Desktop은 스크립트가 설치하지 않으니 먼저 설치·실행해 두세요. 스크립트는 여러 번 실행해도 안전합니다.

직접 하는 경우:

```bash
pnpm install
cp .env.example .env    # 저장소 루트에 하나만. 로컬 값은 그대로 쓰면 됩니다
pnpm db:up              # 로컬 Postgres 17 (Docker, 포트 5433)
pnpm db:migrate         # 마이그레이션 적용
pnpm db:seed            # 예시 데이터 (금융공학·선형대수)
pnpm dev                # http://localhost:3000
```

| 필요한 것 | 버전 | 확인 명령 |
| --- | --- | --- |
| Node | 22 이상 | `node -v` |
| pnpm | 10.28 (corepack) | `pnpm -v` |
| Docker Desktop | 실행 중이어야 함 | `docker ps` |

> ⚠️ **`.env`는 저장소 루트에 하나만 둡니다.** `apps/web/.env.local`이 있다면 지우세요. 예전 안내로 만든 파일이 남아 있으면 그 안의 값(`LLM_PROVIDER=anthropic` 등)이 루트 `.env`를 덮어씁니다.

## 3. 로컬 점검 체크리스트
설치 후 아래를 위에서부터 한 번씩 해 보세요. 전부 통과하면 개발할 준비가 된 것입니다.

### 3.1 환경
- [ ] `pnpm check` 통과 — 5개 패키지 타입체크 + 테스트 82개 (DB 테스트 포함)
- [ ] `http://localhost:3000/api/health` → `{"ok":true,...}`
- [ ] `pnpm build` 성공 (배포 전에 확인)

### 3.2 화면 흐름 (브라우저)
- [ ] **S02 스케줄**: 시드 직후에는 비어 있습니다 → **"재계획"** 을 누르면 금융공학·선형대수 블록이 날짜별로 배치됨
- [ ] **S04 과업 수행**: 블록 클릭 → 시작 → 정지 → 재개 → 종료. 정지한 시간은 학습시간에서 빠짐
- [ ] **수행률 70% 입력** → 잔여율 100% → 30%, 메모가 블록에 붙고 남은 분량이 다시 배치됨
- [ ] 같은 블록에 **50%** → 30% → 15% (현재 잔여분 기준), **0%** 는 잔여율 그대로
- [ ] **S03 전체 과업**: 과목 → 활동 → 블록별 완료율·메모·"부분 수행" 표시
- [ ] **S01 계획 만들기**: 새 과목 추가 → 실라버스 텍스트 제출(아무 내용이나) → 계획 생성 → 스케줄로 이동
- [ ] 다 끝나면 `pnpm db:seed`로 데모 데이터를 원래대로 되돌리기

### 3.3 막히면
| 증상 | 해결 |
| --- | --- |
| `DATABASE_URL이 설정되지 않았습니다` | 루트 `.env`가 없음 → `cp .env.example .env` |
| `pnpm db:up`이 멈춤 | Docker Desktop 재시작 후 다시 실행 |
| `port is already allocated` | 다른 컨테이너가 5433 사용 중 → `docker ps` |
| 스케줄이 비어 있음 | 고장 아님. "재계획" 버튼 |
| 붙여넣은 텍스트와 다른 단원이 나옴 | 정상 (mock은 항상 금융공학 예시를 돌려줌) |

## 4. 현재 진행 상황

| 영역 | 폴더 | 상태 | 지금 있는 것 |
| --- | --- | --- | --- |
| 공통 계약 | `packages/contracts` | ✅ 확정 | Data 2·3·4·7 zod 스키마, 참조·중복 검증, 수행률→잔여율 규칙 |
| DB | `packages/db` | ✅ 동작 | Prisma 7 스키마·마이그레이션·시드, 저장소 계층, 타이머 계산 |
| API | `apps/web/app/api` | ✅ 동작 | 과목·외부 AI 텍스트·가용시간·계획·스케줄·재계획·타이머·수행률 |
| 서비스 LLM | `packages/agent` | 🟡 일부 연결 | `.env`의 `LLM_PROVIDER=gemini`면 외부 AI 텍스트·실라버스 파일 해석을 Gemini(`gemini-3.5-flash-lite`)로, 아니면 mock. 최초 계획은 규칙 기반 정책. 모든 출력은 검증 래퍼 통과 |
| 스케줄러 | `packages/scheduler` | 🟡 기본형 | greedy 배치: 지난 시간 제외, 60분 분할, 선행학습, 보류 후보. 최초·재계획의 10% 여유 폐지는 [구현 PR #142](https://github.com/jaeheechung/swan/pull/142)에서 추적 |
| 화면 | `apps/web/app` | 🟡 임시 디자인 | S01~S04 + 사이드바. **로컬 확인용이며 최종 디자인 아님** |
| 배포 | `apps/web/vercel.json` | ⏸ 설정만 | Vercel 서울 리전 + main 머지 시 마이그레이션 (계정 없음) |

남은 작업은 코드 안의 표시로 찾을 수 있습니다:

```bash
grep -rn "TODO(" apps packages        # 파트별 할 일
grep -rn "구현 가정" apps packages     # 명세 §11 미정값을 임시로 정한 곳
```

## 5. 파트별 시작점

| 파트 | 먼저 볼 곳 | 첫 작업 후보 |
| --- | --- | --- |
| **LLM** | `packages/agent/src/mock.ts`, `index.ts`, `validated.ts` | 서비스 LLM 선택 → F02·F03 실제 해석, F04 블록 구성. 검증 실패 시 재시도·호출 상한 정하기 |
| **스케줄러** | `packages/scheduler/src/index.ts` | 짧은 조각 블록 줄이기(아래 6번 3), 정렬 정책 확정, 실행 중 학습의 선행학습 인정 |
| **백엔드** | `packages/db`, `apps/web/app/api`, `apps/web/lib/server` | 과목 수정·삭제 API, 메모만 고치는 API, F11 선택 API, 로그인·캘린더(결정 후). F09 추가 블록은 [#172](https://github.com/jaeheechung/swan/issues/172)로 제거 |
| **프론트** | `apps/web/app/**`, `apps/web/lib/client` | 최종 디자인, 하루 정리 UX(미기록과 미수행 구별), F11 화면. F09 추가 요청 화면은 [#172](https://github.com/jaeheechung/swan/issues/172)로 제거 |

규칙은 [AGENTS.md](../AGENTS.md) §1, 협업 방법은 [CONTRIBUTING.md](../CONTRIBUTING.md)에 있습니다. 특히:
- `main`에 직접 push하지 않고 브랜치 → PR → 리뷰 1명 → 머지
- `packages/contracts`를 바꾸는 PR은 제목에 `[contract]`, 4개 파트 합의 필요
- PR 전에 `pnpm check`

## 6. 로컬 점검에서 발견한 문제 (2026-11-19)
| # | 내용 | 담당 |
| --- | --- | --- |
| 1 | `apps/web/.env.local`이 남아 있으면 루트 `.env`를 덮어씀 (지금은 코드가 `LLM_PROVIDER`를 안 읽어 증상 없음) | 전원 — 파일 삭제 |
| 2 | 시드 직후 스케줄이 비어 있어 고장으로 오해하기 쉬움 → 임시 디자인에서 빈 화면에 "지금 재계획" 버튼을 둠. 시드에서 배치까지 할지는 결정 필요 | 백엔드 |
| 3 | 짧은 조각 블록: 60분 × 1.1 = 66분이 **60분 + 6분**으로 나뉨, 한 블록이 오늘 14분 + 내일 52분으로 쪼개짐 | 스케줄러 |
| 4 | mock은 붙여넣은 텍스트를 무시하고 항상 금융공학 예시를 돌려줌 (경고 문구는 표시됨) | LLM |
| 5 | 입력 오류 메시지가 영어로 나옴 ("Too small: expected string…") | 백엔드 |
| 6 | 과목 삭제 API가 없어 테스트 과목이 쌓임 (지우려면 데모 초기화 = 전체 삭제) | 백엔드 |

## 7. 팀 결정이 필요한 것
1. ~~**서비스 LLM 선택**~~ — `gemini-3.5-flash-lite` + 구조화 출력으로 결정([#5](https://github.com/jaeheechung/swan/issues/5))
2. **로그인·Google Calendar** — "Google 로그인 = 캘린더 연동"으로 묶을지, MVP 초반엔 지금처럼 가용시간 수동 입력으로 갈지. 백엔드·프론트 모두 영향
3. **GitHub 저장소 설정** — 팀원 초대, CODEOWNERS, F01~F12 이슈 생성 (CONTRIBUTING.md "GitHub 저장소 설정")
