# AGENTS.md — SWAN 코딩 에이전트 작업 지침

이 파일은 Claude Code·Codex 등 코딩 에이전트가 이 저장소에서 작업할 때 **가장 먼저 읽는 규칙**입니다.
(Claude Code는 `CLAUDE.md`를 통해 이 파일을 읽습니다.)

## 0. 먼저 읽을 것
- 제품 명세: `docs/spec/SWAN-spec.md` — §3(확정 결정), §4(기능), §8(공통 스키마), §9(핵심 규칙), §11(미정 사항)
- 구현 방향: `docs/01-implementation-plan.md`

## 1. 절대 규칙 (명세에서 확정된 것)
1. **공통 계약은 `packages/contracts/src/schemas.ts` 하나뿐이다** (회의에서 기획안대로 확정). Data 2·3·4·7번 필드를 임의로 추가·삭제·의미 변경하지 않는다. 바꿔야 하면 작업을 멈추고 사람에게 알린다. LLM 출력과 사용자 입력은 저장 전에 zod 스키마와 `validatePlanData`(참조·소속·중복)를 모두 통과시킨다.
2. **U5 제외 필드**(`StudyUnit.priority_level`, `prior_studied`, `prior_studied_on`)를 복원하지 않는다.
3. **수행률 처리(F07)는 코드다.** 잔여율 = 이전 잔여율 × (1 − 수행률/100), 수행률은 0~100 정수. `packages/contracts/src/progress.ts`의 `applyProgress`만 사용한다. LLM으로 수행 메모를 해석해 잔여율을 바꾸지 않는다.
4. **LLM은 두 곳에서만 쓴다:** 학습 자료 해석(F02·F03 — 외부 AI 아웃풋 텍스트, 그리고 실제 실라버스 파일·텍스트의 직접 해석 [#166](https://github.com/jaeheechung/swan/issues/166)), 최초 블록 구성(F04). 사용자 추가 블록 요청(F09의 새 블록 생성)은 [결정 #172](https://github.com/jaeheechung/swan/issues/172)로 제거했다. 기존 블록 재배정·보류 후보·시간 배치는 `packages/scheduler`(코드).
5. 최초 계획과 재계획 모두 일괄 여유시간과 블록별 10% 가산을 적용하지 않는다. 60분 과업은 60분으로 배정하고, 계획 블록은 최대 60분이다. 이미 지난 시간은 가용시간에서 제외한다. [결정 #89](https://github.com/jaeheechung/swan/issues/89)
6. 타이머 종료 ≠ 100% 완료. 수행률 0% ≠ 완료. 보류 ≠ 삭제.
7. **폐기된 와이어프레임 하이퍼링크 결과물은 참고하지 않는다.**
8. §11의 미정 값은 임의로 정해도 되지만, 코드에 `// 구현 가정:` 주석을 남긴다.

## 2. 폴더와 담당
| 경로 | 내용 | 담당 파트 |
| --- | --- | --- |
| `apps/web` | Next.js 화면(S01~S04) + API 라우트 | 프론트엔드 / 백엔드 |
| `packages/contracts` | 공통 스키마(zod) + 수행률 규칙 | 전원 합의 |
| `packages/agent` | 서비스 LLM 호출·프롬프트·출력 검증 | LLM 에이전트 |
| `packages/scheduler` | 시간 배치·재배정·보류 후보 | 스케줄러 |
| `packages/db` | Prisma 스키마·마이그레이션·저장소 계층 | 백엔드 |

자기 작업 범위 밖의 폴더는 수정하지 않는다. 필요하면 PR 설명에 요청으로 남긴다.

## 3. 작업 방식
- 작업 전 `pnpm install`, 작업 후 반드시 `pnpm check`(typecheck + test)와 `pnpm lint`(apps/web ESLint, 경고도 실패)를 통과시킨다. DB 테스트는 로컬 Postgres가 필요하다(`pnpm db:up`, `docs/02-dev-environment.md`).
- API 라우트는 Prisma를 직접 쓰지 않고 `@swan/db`의 저장소 계층만 쓴다. DB 스키마를 바꾸면 마이그레이션 파일을 함께 커밋한다.
- 가짜로 만들었거나 단순화한 부분에는 `TODO(LLM 파트)` · `TODO(스케줄러 파트)` · `TODO(프론트 파트)` · `TODO(백엔드 파트)`를 단다.
- 규칙·계산 로직에는 vitest 테스트를 함께 추가한다. 명세 §10.2 사례를 테스트 이름에 그대로 써도 좋다.
- 커밋 메시지: `feat(web): ...`, `fix(scheduler): ...`, `test(contracts): ...` (Conventional Commits)
- `main`과 `release`(운영 배포 전용, `docs/04-deploy.md` 6절)에 직접 push하지 않는다(첫 배포 때 저장소 소유자의 1회만 예외). 작업 브랜치(`main`에서 분기)에서 커밋하고 PR로 올린다.
- `.env*`, API 키를 커밋하지 않는다.
- 패키지를 새로 추가할 때는 이유를 PR에 적는다.
