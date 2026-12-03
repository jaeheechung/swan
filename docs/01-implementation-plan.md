# SWAN 구현 방향

`docs/spec/SWAN-spec.md`(2026-11-16 명세)를 읽고 정리한 구현 방향입니다. 기술 스택은 §3에 확정·결정 대기를 구분해 두었고, 명세가 "미정"으로 둔 값은 §6에 **구현 가정**으로 모았습니다 (팀이 바꿀 수 있음).

## 1. 한 문장 요약
**LLM은 "말을 구조로 바꾸는 일"만, 코드는 "숫자와 시간"을 전부.**
외부 AI 텍스트 → (LLM) 공통 스키마 → (LLM) 태스크 블록 → (코드) 스케줄 → 타이머 → (코드) 수행률·잔여율 → (코드) 재배정.

## 2. 명세에서 확정된 것 — 구현할 때 바꾸면 안 되는 것
| 항목 | 확정 내용 | 코드 위치 |
| --- | --- | --- |
| 공통 스키마 | Data 2 `Course`(직접 작성), 3 `Chapter/StudyUnit`·4 `ProblemSet/QuestionItem`(외부 AI 텍스트를 정규화), 7 `Task/TaskItem` | `packages/contracts/src/schemas.ts` |
| 제외 필드 (U5) | 단원 중요도·기존 학습 여부·기존 학습 날짜 없음 | `StudyUnit`이 `.strict()`로 거부 |
| 수행률 (U4) | 현재 잔여분 기준 0~100 정수. `잔여 × (1 − 수행률/100)`. 100→30→15→0 | `packages/contracts/src/progress.ts` |
| 메모 | 블록(`task_id`)에 귀속, 재배정·보류에도 유지. 잔여율을 바꾸지 않음 | `recordProgress` |
| LLM 사용처 | F02·F03 해석(외부 AI 텍스트 + 실제 실라버스 파일·텍스트 직접 해석, [#166](https://github.com/jaeheechung/swan/issues/166)), F04 최초 블록 **만**. F09 추가 블록 요청은 [#172](https://github.com/jaeheechung/swan/issues/172)로 제거 | `packages/agent` |
| 코드 처리 | F07 수행률 / F09 기존 블록 재배정, F10 보류 후보, 배치 | `packages/contracts` / `packages/scheduler` |
| 운영값 | 계획 블록 ≤ 60분. 최초·재계획 모두 일괄 여유 및 블록별 10% 가산 없이 배정하고 지난 시간은 제외한다 | `packages/scheduler` · [결정 #89](https://github.com/jaeheechung/swan/issues/89) |
| 재계획 트리거 | 태스크 종료, 캘린더 변경, 새 블록 추가, 전날 미처리 정리 ("하루 1회" 아님) | 백엔드 |
| 시간 표현 | 날짜 + 시작·종료 시각 (Google Calendar 기반) | `ScheduleBlock` |
| 폐기 | 와이어프레임 하이퍼링크 결과물 참고 금지 | — |

## 3. 기술 스택
| 영역 | 선택 | 상태 | 이유 |
| --- | --- | --- | --- |
| 언어 | TypeScript 하나로 통일 | 확정 | 4개 파트가 같은 스키마 타입을 import → 계약 불일치가 컴파일 에러로 드러남 |
| 웹 | Next.js 16 (App Router) | 확정 | 화면 + API 라우트를 한 앱에서. Vercel 배포가 쉬움 |
| 스키마 검증 | zod 4 | 확정 | LLM 출력·사용자 입력을 같은 스키마로 런타임 검증 |
| 저장소 구조 | pnpm 모노레포 (`apps/*`, `packages/*`) | 확정 | 파트별 폴더 분리 → 병렬 작업 시 머지 충돌 최소화 |
| DB | Postgres — 개발: 로컬 Docker(Postgres 17) / 운영: 서버 Postgres(Supabase 서울 권장, Neon 대안) | 확정 | 앱은 풀링 연결, 마이그레이션은 직접 연결. SQLite는 쓰지 않음 |
| ORM | Prisma 7 (`@prisma/adapter-pg`) | 확정 | `packages/db`. API는 Prisma를 직접 쓰지 않고 저장소 계층만 사용 |
| 테스트 | vitest | 확정 | 수행률·스케줄 규칙을 §10.2 사례로 검증. 저장소 계층은 테스트용 DB로 검증 |
| 배포 | Vercel (서울 `icn1`) + 서버 Postgres | 확정 (계정 생성 전) | `docs/04-deploy.md` |
| 서비스 LLM | 제안: Claude API, 구조화 출력(도구 호출 + JSON 스키마) | **LLM 파트 결정 대기** | 지금은 mock. 출력 → zod + `validatePlanData` 검증 래퍼는 이미 있음 |

> ⚠️ **팀 결정이 필요한 것:** 원본 IA는 로그인을 범위 밖으로 두었는데, Google Calendar 연동에는 Google OAuth 로그인이 사실상 필요합니다. "Google 로그인 = 캘린더 연동"으로 묶을지, MVP 초반엔 가용시간 수동 입력으로 대체할지 정해 주세요.
> 2026-12-02: 사용자 테스트는 로그인(#87)으로 참가자를 나눕니다. 2026-12-03에 방식을 **Google 로그인**(#261)으로 바꿨습니다. Google 캘린더 연동(#210)은 로그인과 별개이고, 연동하지 않으면 가용시간을 수동 입력합니다.

## 현재 진행 상태 (뼈대 완료)
가짜 LLM 응답으로 **S01 입력 → 계획 생성 → S02 스케줄 → S04 타이머 → 수행률·메모 → 잔여율 갱신 → 자동 재계획 → S03 확인**이 브라우저에서 끝까지 돕니다.

| 영역 | 지금 있는 것 | 진짜로 동작? |
| --- | --- | --- |
| 공통 계약 `packages/contracts` | Data 2·3·4·7 zod 스키마, `validatePlanData`, `applyProgress`/`recordProgress` | ✅ |
| DB `packages/db` | Prisma 스키마·마이그레이션·시드, 저장소 계층(저장 전 zod + `validatePlanData`, 같은 수행 응답 1회 적용), 타이머 계산 | ✅ |
| 에이전트 `packages/agent` | `SwanAgent` **mock**(고정 예시 반환) + 출력 검증 래퍼 `withValidation` | 🟡 mock |
| 스케줄러 `packages/scheduler` | 베이스라인 greedy: 지난 시간 제외, 60분 분할, 선행학습, 보류 후보 반환 | 🟡 10% 가산 폐지·배정 길이 변경은 [구현 PR #142](https://github.com/jaeheechung/swan/pull/142)에서 추적 |
| API `apps/web/app/api` | 과목·외부 AI 텍스트·가용시간·계획 생성·스케줄·재계획·세션/타이머·수행률(→자동 재계획)·전체 과업 | ✅ |
| 화면 `apps/web/app` | S01~S04 + 사이드바 임시 디자인 (로컬 확인용, 최종 디자인 아님) | 🟡 최종 디자인 전 |
| 배포 | `vercel.json`(icn1, `release` 브랜치만 배포), 운영 빌드 안에서 마이그레이션 | 설정만 (계정 없음) |

가짜이거나 단순화한 곳에는 `TODO(LLM 파트)`, `TODO(스케줄러 파트)`, `TODO(프론트 파트)`, `TODO(백엔드 파트)`를 달아 두었습니다. `grep -rn "TODO(" apps packages`로 찾을 수 있습니다.

## 4. 단계별 계획
각 단계 끝에 **실제로 돌아가는 화면**이 있도록 "얇은 수직 슬라이스" 방식으로 갑니다.

### Phase 0 — 기반 (지금 ~ 1주)
- [x] 저장소 뼈대, CI, 수행률 규칙 + 테스트
- [x] 공통 스키마 Data 2·3·4·7 — 회의에서 기획안대로 확정, 코드 반영 + 참조·중복 검증(`validate.ts`)
- [ ] GitHub 저장소 생성·CODEOWNERS·이슈 F01~F12 생성
- [x] §3 기술 스택 (서비스 LLM 제외)
- [ ] 서비스 LLM 선택(LLM 파트), Google 로그인·캘린더 연동 여부 결정

### Phase 1 — 가짜 데이터로 끝까지 한 바퀴 (1~2주) ✅ 뼈대 완료
목표: **입력 → 블록 → 배치 → 타이머 → 수행률 → 재배치** 가 화면에서 돈다. LLM은 고정 JSON(mock)으로 대체.
아래 표는 원래 분담안입니다. 뼈대는 한 번에 연결해 두었고, 각 파트는 자기 칸의 `TODO(…파트)`부터 진짜로 채웁니다.
| 파트 | 작업 |
| --- | --- |
| 프론트 | S01 과목 입력 폼(F01) · 텍스트 붙여넣기 칸, S02 시각별 스케줄(F05), S04 원형 타이머(F06)·수행률 1%p 입력·메모(F07) |
| 백엔드 | API 라우트 (`POST /api/courses`, `POST /api/plan`, `POST /api/tasks/:id/progress` 등), Postgres + Prisma 저장, 수행률 저장 후 재계획 호출 |
| LLM | `SwanAgent` mock 구현 + 외부 AI용 프롬프트 3종 초안(`EXTERNAL_PROMPTS`) + 기대 출력 서식 |
| 스케줄러 | 베이스라인 greedy 개선, 재배정(잔여율 > 0 블록 재투입), 보류 후보 반환 |

### Phase 2 — 실제 LLM과 저장 (2주)
- F02·F03 실제 해석 (외부 AI 텍스트 → 3·4번), 누락 경고 표시
- F04 최초 블록 구성 (활동·차수·반복·수행 지침), zod 검증 + 재시도
- ~~DB 영속화~~ ✅, F12 전체 과업(S03) 기본 ✅, F10 보류 후보 표시 ✅ / F11 핵심 충돌 선택
- F08 예상시간 보정 1차 (선형 비례 — 구현 가정)

### Phase 3 — 현실 연동 (2주)
- Google Calendar 읽기 → 가용 시간 구간, 캘린더 변경 시 재계획
- ~~F09 상시 추가 요청 창구 (LLM 새 블록 → 같은 스케줄러)~~ — [#172](https://github.com/jaeheechung/swan/issues/172)로 제거
- 하루 정리 UX (지난 과업 확인, 미기록 ≠ 미수행 구별)
- 수행 후 랩업 메모용 외부 AI 프롬프트

### Phase 4 — 사용자 테스트
- Vercel 배포, 시험 2~3주 전 학생 대상 테스트, 피드백 → §11 미정값 확정

## 5. 팀 분업과 병렬 작업
명세 §7의 4개 파트가 폴더에 대응합니다: LLM → `packages/agent`, 스케줄러 → `packages/scheduler`, 백엔드 → `packages/db`와 `apps/web`의 API(`app/api`, `lib/server`), 프론트 → `apps/web`의 화면(`app/**/page.tsx`·컴포넌트, `lib/client`).
각자 자기 폴더에서 브랜치를 따서 작업하면 서로 파일을 거의 건드리지 않습니다. 공통으로 겹치는 곳은 `packages/contracts`이고, 여기는 사람이 합의해서만 바꿉니다. `apps/web`은 프론트·백엔드가 함께 쓰므로 API 응답 형식을 바꿀 때는 서로 알립니다.

```
          packages/contracts  (전원 합의)
         ↗        ↑         ↖
apps/web    packages/agent    packages/scheduler
(프론트·백엔드)   (LLM)            (스케줄러)
    ↓
packages/db (백엔드) — Prisma 스키마·마이그레이션·저장소 계층
```

## 6. 미정 사항 처리 원칙 (명세 §11)
- 막히지 말고 **임시값을 정해서 진행**하되 `// 구현 가정:` 주석 + PR에 기록 (`grep -rn "구현 가정" apps packages`)
- 확정된 의미(수행률 기준, 1%p, 잔여 0 = 완료, 메모 유지)는 임시값으로도 바꾸지 않음

### 지금 코드에 들어간 구현 가정
| 구분 | 구현 가정 | 위치 |
| --- | --- | --- |
| 수행률 | 잔여율 내부 정밀도 소수 4자리 (DB `DECIMAL(7,4)`), 반올림만으로 양수 잔여가 0이 되지 않음 | `contracts/progress.ts`, `db/schema.prisma` |
| 날짜 | 날짜 표기 `YYYY-MM-DD`, 화면 표시·입력 시간대는 한국 시간(Asia/Seoul) | `contracts/schemas.ts`, `web/lib/client/format.ts` |
| 사용자 (#87, #261) | Google 로그인(OpenID Connect, 범위 `openid email`), 서버 세션 30일. 처음이면 가입 코드(`SWAN_SIGNUP_CODE`)와 인원 상한(`SWAN_SIGNUP_LIMIT`) 확인. 비밀번호 없음. 운영 빌드는 언제나 로그인 필수, 로컬 개발은 데모 사용자(`DEMO_USER_ID`)와 데모 초기화 API | `db/src/accounts.ts`, `web/lib/server/login.ts`·`repo.ts`, `web/proxy.ts` |
| 시간 조건 | Google Calendar 대신 S01에서 날짜별 시간 구간 수동 입력, 기본값 오늘부터 7일 19:00~22:00. `PUT /api/availability`는 날짜 구간(`windows`) 또는 요일별 시간(`weekly`, #92) 중 하나를 받음 | `web/app/plan/new`, `web/app/api/availability` |
| 주간 가용시간 (#92, 설계 정리 D1) | `PUT /api/availability {weekly: [{weekday: MON~SUN, start: HH:MM, end: HH:MM\|24:00}]}`(최대 168개, `windows`와 함께 보내거나 둘 다 없으면 400). 패턴을 그대로 `weekly_availability_slot`(요일 0=일요일~6, 자정부터 분, 종료 1440 = 그날 끝)에 저장하고 날짜 구간은 비움 — 날짜 구간 입력(`windows`)을 저장하면 반대로 패턴을 비움(둘 중 하나만). 날짜로 펼치는 일은 재계획 때마다 스케줄러가 `weeklyWindows`로 함(한국 시각 기준, 어제 ~ 마지막 시험일, 과목별 마감은 시험일 0시) — 과목 추가·시험일 변경 뒤에도 다시 보낼 필요 없음. 화면용 구간은 스케줄러 `listAvailableWindows`(같은 펼치기 규칙, 맞닿은 구간은 합침)로 만들어 일정 응답 `windows`와 PUT 응답에 담음. 자정을 넘는 구간은 거부(~24:00 + 다음 요일 00:00~으로 나누면 스케줄러가 이어 씀). 저장+재계획 한 트랜잭션. `GET`은 `{windows, weekly}` | `db/prisma/migrations/20261126100000_weekly_availability`, `db/src/repository.ts`, `scheduler/src/dated-availability.ts`, `web/lib/shared/weekly-availability.ts`, `web/lib/server/planning.ts`, `api/availability` |
| DB 전용 테이블 | 배정(`schedule_block`)·실행 세션·타이머 이벤트·수행률 기록·보류 후보·블록 보조값(예상시간·지침)·외부 AI 원문 — 명세 §8.8 참고안 기반, contracts에는 없음 | `db/prisma/schema.prisma`, `db/src/types.ts` |
| 블록 보조값 | 에이전트가 블록과 함께 초기 예상시간·수행 지침(`TaskBlockMeta`)을 냄 | `agent/src/types.ts` |
| mock 예상시간 | 학습 60분, 문항당 20분, 복습 30분 | `agent/src/mock.ts` |
| 잔여 예상시간 (F08) | 초기 예상시간 × 잔여율 (선형 비례, 올림, 최소 1분) | `web/lib/shared/plan-math.ts` |
| 스케줄러 | 정렬: 시험일 → 중요도(HIGH>NORMAL>LOW) → CORE 먼저 → 차수 → 학습·인출·복습, 시험일 0시(UTC) 전까지만 배정, 예상시간 없으면 60분. 기존의 블록별 10% 가산은 #89에서 폐지 결정 | `scheduler/src/index.ts` |
| 재계획 | 끝난 배정은 기록으로 남기고 앞으로의 배정만 교체, 일찍 끝낸 배정은 종료 시각을 줄여 남김, 실행 중 세션의 배정은 보호, 같은 사용자의 쓰기·재계획은 병합하지 않고 직렬화(advisory 잠금, 대기 5초 초과 409) | `db/src/repository.ts`, `web/lib/server/planning.ts` |
| 실행 중 과업 보호 (#70) | 실행 중(RUNNING·PAUSED) 세션이 있는 Task는 배정과 무관하게(배정 시간을 넘긴 추가시간·지난 배정·배정 없이 시작) 이번 배치에서 빼고 선행조건(`inProgressTasks`)으로만 넘김. 마지막 타이머 이벤트(START·PAUSE·RESUME)로부터 180분(`STALE_SESSION_MINUTES`)이 지난 세션은 방치로 보고 보호하지 않음 — 그 Task는 다시 배치되거나 보류 후보가 되고, 세션은 끝내지 않음(실제 학습시간을 추측하지 않음). 앞으로의 배정 없이 RUNNING인 세션은 지금부터 30분(`RUNNING_SESSION_BUSY_MINUTES`)을 공부 중으로 보고 가용시간에서 빼며 같은 과목 연속 학습 시간에도 넣음, PAUSED는 Task만 보호 | `db/src/repository.ts`(`listActiveSessions`), `web/lib/server/planning.ts` |
| 최초 계획 | 과목당 한 번 (이미 블록이 있는 과목은 제외, 학습범위 없는 과목은 거부). LLM 호출은 잠금 밖, 저장 직전 잠금 안에서 다시 확인(그사이 계획이 생겼으면 409), 저장과 재계획은 한 트랜잭션(재계획 실패 시 블록도 저장 안 됨, 다시 요청하면 LLM 재호출) | `web/lib/server/planning.ts` |
| 학습 강도 (#113) | `POST /api/plan {course_ids?, intensity?}`의 `intensity`: `FOCUSED`(핵심 위주)·`STANDARD`(기본)·`REINFORCED`(반복 강화), 생략하면 `STANDARD`(기존 클라이언트 호환), 그 밖의 값은 400 `VALIDATION`(path `intensity`). #109 결정 전 가정: 요청 한 번에 하나(대상 과목 전체에 같은 값), 저장하지 않음(재계획·추가 요청에는 안 씀), 과목 중요도와 별개. `@swan/agent`의 `buildInitialTasks(ctx, {intensity})`로 넘기고, 검증 래퍼가 값을 다시 확인(`AgentInputError` 400)하고 기본값을 채움. 공통 스키마 변경 없음. 강도별 생성 정책은 #114(`TODO(LLM 파트)`, mock은 아직 안 씀), 선택 UI는 #115 | `agent/src/types.ts`, `agent/src/validated.ts`, `web/lib/server/planning.ts`, `api/plan` |
| 타이머 | 이벤트 시각은 서버 시각, 60분 확인은 안내만 하고 추가시간도 실제 학습시간에 포함, 새로고침 시 진행 중 세션만 이어받음, Task당 진행 중(RUNNING·PAUSED) 세션 하나(DB 부분 유일 인덱스), 마이그레이션 시 기존 중복은 가장 늦게 시작한 것만 남기고 마지막 이벤트 시각에 END 이벤트를 덧붙여 종료(실제시간 0) | `db/prisma/migrations/20261124000000_execution_session_one_active`, `web/app/api/sessions`, `web/app/api/tasks/[taskId]/sessions`, `db/src/timer.ts`, `web/app/run/[taskId]` |
| 수행 응답 | 클라이언트가 만든 `request_id`로 1회 적용, 같은 ID에 다른 내용이면 409, 세션당 수행률 하나, 수행률 확정과 재계획은 별도 트랜잭션이고 같은 ID 재전송(duplicate)도 재계획 | `db/src/repository.ts`, `web/lib/server/planning.ts` |
| 메모 수정 | `PATCH /api/tasks/:taskId/note` → `{ task }`, `note` 필수(빈 본문은 400)·2,000자·빈 값/공백은 null·다른 키 거부, 수행률 기록·재계획 없음, 실행 중 세션·완료 블록도 수정 가능. 메모 없는 수행률 제출은 `resume_note`를 다시 쓰지 않고, 메모가 있는 제출과 메모 수정이 동시에 오면 나중 커밋이 이김 | `web/app/api/tasks/[taskId]/note`, `db/src/types.ts`, `db/src/repository.ts` |
| 과목 수정·삭제 (#80) | `PATCH /api/courses/:courseId`는 보낸 필드만 수정(기본값 미적용, `CourseInput.partial()` 대신 `CourseUpdate`), 빈 본문·다른 키·null은 400. 시험일·중요도 값이 실제로 바뀌고 그 과목에 블록이 있을 때만 같은 잠금 트랜잭션에서 재계획(재계획 실패 시 수정도 롤백), 이름만·같은 값·블록 없는 과목이면 재계획 없음(배정 ID 그대로). `DELETE`는 이슈 제안대로 블록·실행 기록이 없는 과목만 삭제: 실행 기록(타이머 세션·수행률 기록)이 있으면 409 `COURSE_HAS_RECORDS`, 기록 없이 블록만 있으면 409 `COURSE_HAS_BLOCKS`(기록 먼저 판정), 없으면 학습범위·문제 자료·원문을 연쇄 삭제하고 재계획 없음. 둘 다 200 `{ course, replanned, schedule }`. 소프트 삭제 없음(나중에 전환 가능), 원문 저장과 삭제가 겹친 FK 위반은 404 | `db/src/types.ts`, `db/src/errors.ts`, `db/src/repository.ts`, `web/lib/server/planning.ts`, `web/lib/server/http.ts`, `api/courses/[courseId]` |
| 시험 시각 (#146) | 시작 시각 `course.exam_start_at`(DB 전용, 화면 표시용)은 종료 시각이 있을 때만 넣을 수 있고, 종료를 지우면 함께 지워짐. `GET /api/courses`는 `exam_start_at` 맵도, 등록·수정 응답은 `exam_start_at`도 돌려줌(마이그레이션 `20261203010000_course_exam_start`). 아래는 종료 시각: 과목별 `course.exam_end_at`(DB 전용, 공통 Course에는 없음)은 학생이 등록·수정 때 넣는 선택값. 시간대가 있는 ISO 8601만 받고, 한국 시각 날짜가 시험일과 같고 그날 0시보다 늦어야 함(아니면 400, 시험일만 바꿔 어긋나도 400 — 자동으로 지우지 않음). 재계획 때마다 `listExamEnds`로 읽어 스케줄러 `examEndByCourseId`로 넘기고, 종료 시각이 없는 과목은 맵에서 빠져 시험일을 비우지 않음(예시·기본 시각 없음). 시험일 공용 가용시간(#143)이 바뀌므로 재계획 조건은 그 과목이 아니라 **사용자의 어느 과목에든 블록이 있을 때**: `PATCH`로 값이 실제로 바뀌면, `POST`로 종료 시각을 넣어 등록하면(응답 201 `{course, exam_end_at, replanned, schedule}` — `schedule`은 재계획했을 때만, 아니면 null. 종료 시각 없는 등록은 기존처럼 잠금·재계획 없음), `DELETE`로 종료 시각이 있던 과목을 지우면(비워 둔 시험일 시간을 다시 씀) 같은 잠금 트랜잭션에서 재계획. `GET /api/courses`는 `exam_end_at: {course_id: ISO}` 맵을 함께 돌려줌. 마이그레이션은 main의 `20261130030000_fixed_event_exclusion` 뒤 순서(`IF NOT EXISTS` — 옛 이름 `20261130000000_course_exam_end`로 적용한 DB에서도 다시 실행 가능) | `db/prisma/schema.prisma`, `db/prisma/migrations/20261130040000_course_exam_end`, `db/src/types.ts`, `db/src/mappers.ts`, `db/src/repository.ts`, `web/lib/server/planning.ts`, `api/courses`, `api/courses/[courseId]` |
| 자료 재제출 (#83) | 같은 과목+종류(실라버스·짭라버스는 한 단위 / 문제 목록)를 다시 내면 교체: 실라버스 계열은 그 과목의 챕터·단원과 옛 단원에 묶인 문제 자료·문항까지 지우고(경고로 알림), 문제 목록은 문제 자료·문항만 지운 뒤 새 해석 결과를 저장. 원문은 지우지 않고 저장 시점도 그대로(잠금 밖 사전 확인 뒤·LLM 전). 지울 것이 있는데 그 과목에 실행 기록·블록이 있으면 409 `COURSE_HAS_RECORDS`/`COURSE_HAS_BLOCKS`(#80과 같은 판정, 기록 먼저), 지울 것이 없으면(처음 제출·계획 후 문제 목록 첫 제출) 지금처럼 더함. 빈 해석 결과(입력 배열이 모두 비었을 때만: 실라버스는 챕터·단원 모두 0개, 문제 목록은 문제 자료·문항 모두 0개)는 기존 데이터를 지우지 않음(경고). 챕터만·문제 자료만 있는 결과는 빈 결과가 아니라 그대로 교체·추가(응답과 DB 일치). LLM은 잠금 밖, 잠금 안에서 404·409·validatePlanData를 다시 확인한 뒤 교체, 동시 재제출은 병합 없이 나중 커밋이 이김, 재계획 없음. 응답 201에 `removed`(지운 챕터·단원·문제 자료·문항 수) 추가 | `db/src/repository.ts`, `db/src/errors.ts`, `web/lib/server/planning.ts`, `web/lib/server/http.ts`, `api/courses/[courseId]/sources` |
| 추가 블록 요청 (#82, [#172](https://github.com/jaeheechung/swan/issues/172)로 제거 예정: #173·#174·#175) | `POST /api/extra-requests {request_id, text, course_id?}`. 텍스트 2,000자(trim 후, 넘으면 400), 한 요청 새 블록 최대 10개(넘으면 422 `EXTRA_LIMIT`, 저장 안 함). `request_id`는 사용자별(`extra_request` PK = owner_id + request_id, 8~100자). 같은 ID 재전송: 완료(빈 결과 포함)면 처음 만든 task_ids + 현재 일정(`duplicate: true`, LLM 재호출·재계획 없음), 처리 중이면 409 `REQUEST_IN_PROGRESS`, 실패면 다시 시도(attempt + 1), 내용이 다르면 409 `REQUEST_ID_REUSED`. 처리 중 임대 2분(넘으면 같은 ID 재전송이 이어받고 옛 시도는 저장 못 함). 대상은 최초 계획(Task)이 있는 과목만(course_id 없으면 그런 과목 전체 맥락, 계획 없는 과목 409·없는 과목 404). 빈 결과는 200 "추가할 블록이 없습니다"·재계획 없음, 새 블록이 있으면 201. LLM은 잠금 밖, 잠금 안에서 기록 재확인 후 저장(최신 계획 기준 검증) + 완료 표시 + 재계획을 한 트랜잭션(실패 시 모두 롤백, 기록은 FAILED). 같은 사용자의 다른 요청이 동시에 와서 충돌하면 병합 없이 늦은 쪽 422. 요청 원문은 접수 시점(LLM 전)에 저장되어 실패해도 남고, 데모 초기화 때 함께 지움 | `db/prisma/schema.prisma`, `db/prisma/migrations/20261125000000_extra_request`, `db/src/types.ts`, `db/src/repository.ts`, `web/lib/server/planning.ts`, `web/lib/server/views.ts`, `api/extra-requests` |
| 하루 정리 (#88) | 지난 배정(end ≤ now)에 `review_status`: 그 배정에 연결된(`progress_record.block_id`) 수행률 기록이 없으면 `UNRECORDED`(결과 미확인), 모두 0%면 `CONFIRMED_ZERO`, 양수가 하나라도 있으면 `RECORDED`, 앞으로의·진행 중 배정은 `null`. 수행률 기록에 세션의 배정 또는 `/progress`의 선택 `block_id`(세션 배정과 다르면 409, 다른 Task·사용자의 배정은 404)를 남기고, 기존 기록은 세션 기준으로 마이그레이션 백필, 둘 다 없는 task 단위 수행률은 배정에 추측 연결하지 않음. `POST /api/review {request_id, items[1~50]: block_id·progress_percent·note?}`: `request_id`는 사용자별 8~100자(항목 기록 ID는 `${request_id}#${block_id}`, `review_request_id` 열로 재전송 판정), 같은 블록의 여러 배정은 시작 시각 순으로 `recordProgress`(같은 트랜잭션 기록은 잔여율 내림차순으로 조회), 저장+재계획 한 트랜잭션(재계획 실패 시 전부 롤백, 재전송 duplicate는 재계획 없이 현재 일정), 하나라도 걸리면 전체 미적용: 끝나지 않은 배정 `BLOCK_NOT_PAST`·이미 기록된 배정 `BLOCK_ALREADY_REVIEWED`(정정은 `/progress`)·잔여 0 `TASK_COMPLETED`·실행 중 세션 `SESSION_ACTIVE`(모두 409, `issues: [{block_id}]`). 수행률 없이 끝난 세션이 있으면 가장 늦게 끝난 것에 연결(세션당 수행률 하나 유지). 미응답 자동 0%·다음 날 잠금·알림 없음 | `db/prisma/schema.prisma`, `db/prisma/migrations/20261126000000_progress_record_block`, `db/src/types.ts`, `db/src/errors.ts`, `db/src/repository.ts`, `web/lib/server/views.ts`, `web/lib/server/planning.ts`, `web/lib/server/http.ts`, `api/review` |
| 실제 완료 시각 (#96, 설계 정리 D2) | 재계획 입력은 task 단위 `completedTaskEnds`(task_id → ISO) 하나. 잔여율을 처음 0으로 만든 수행률 기록(remaining_before > 0, remaining_after = 0)을 기준으로 연결된 종료 세션의 `ended_at` → 연결된 배정의 `end_at`(기록 시각보다 늦으면 기록 시각) → 기록의 `created_at` 순으로 고름(`listTaskCompletions`의 `source`: SESSION_END·BLOCK_END·RECORDED). 하루 정리로 다음 날 응답해도 배정 종료 시각이 쓰여 한국 날짜 기준 복습 간격이 밀리지 않음. 학습·인출·복습 모두 담고(2차 복습 목표일은 1차 복습 완료 시각에서), 단원 단위 시각은 스케줄러가 기준 과업에서 유도. 선행학습용 `completedUnitIds`는 그 단원 UNIT 범위 LEARN 중 가장 낮은 회차 전부가 잔여 0이어야 완료(A1·A2로 나뉜 첫 학습), 2회독 이상과 추가 요청(F09, 완료된 `extra_request.task_ids`)으로 만든 LEARN은 보강이라 뺌(그 단원 LEARN이 추가 요청 것뿐이면 그것으로 판단). 0%·70% 응답·타이머만 끝낸 과업은 시각 없음. 새 열·마이그레이션 없음 | `db/src/types.ts`, `db/src/repository.ts`, `web/lib/shared/plan-math.ts`, `web/lib/server/planning.ts` |
| S03 중단원 묶음 (#104) | `GET /api/overview`의 과목마다 `chapters[].units[].activities[].tasks`(과목 → 대단원 → 중단원 → 활동 → 과업)와 `unassigned` 추가, 기존 `activities`(과목 → 활동)·필드는 그대로(화면 전환 뒤 제거, `TODO(백엔드 파트)`). 과업의 중단원 `unit_ids` = 범위의 UNIT ∪ 문항의 unit_ids(선행 조건 `required_unit_ids`는 넣지 않음), 다른 과목·없는 단원은 버리고 중복 없이 대단원 순 → display_order → 조회 순(DB에서는 unit_id 순). #91 합의 전 임시로 여러 중단원에 걸친 과업은 첫 중단원(`unit_ids[0]`) 한 곳에만 놓고 `unit_ids`로 함께 다루는 중단원을 표시할 수 있게 함. 집계는 과업 수(배정·블록 수 아님)로 더해짐: 중단원 합 = 대단원, 대단원 합 + unassigned = 과목. 대단원 순서 = 저장 순(created_at, Chapter에 순서 필드 없음), 중단원 = display_order → 조회 순(DB에서는 unit_id 순), 활동 안은 학습 → 인출 → 복습, 차수 → 생성 순(기존 규칙). 중단원을 못 찾은 과업은 `unassigned`(과목 집계 포함), 과업 없는 대단원·중단원도 0 집계로 포함. 제3 활동 명칭은 정하지 않음. 화면은 아직 기존 묶음(`TODO(프론트 파트)`) | `web/lib/server/views.ts`, `api/overview` |
| 캘린더 일정 제외 (#93, 설계 정리 D1) | `PUT /api/calendar/busy {busy: [{start, end}]}`(최대 1,000개, 구간 규칙은 날짜 구간 입력과 같음)로 캘린더의 바쁜 구간을 통째로 교체(바뀐·취소된 일정 반영) + 재계획, 응답 `{busy, schedule}`, `GET`은 `{busy}`. 가용시간(`availability_window`)과 따로 `calendar_busy_interval`에 저장해 서로 덮어쓰지 않고, 재계획 때 바쁜 구간을 실행 중 배정과 함께 스케줄러 입력 `busy`로 넘겨 스케줄러가 가용시간에서 뺌(설계 정리 D1, 월 19~22시 + 20~21시 일정 → 19~20시·21~22시). 겹치는·가용시간 밖 일정도 그대로 저장. 저장+재계획 한 트랜잭션, 같은 값이어도 재계획, 데모 초기화 때 지움. Google 로그인·서버 측 FreeBusy 조회(#6·#87) 전이라 읽은 구간을 API로 받음 — 서버가 직접 읽게 되면 같은 서비스(`saveCalendarBusyAndReplan`)를 부름(`TODO(백엔드 파트)`). 화면 표시(`schedule.windows`는 입력 가용시간 그대로)는 `TODO(프론트 파트)` | `db/prisma/schema.prisma`, `db/prisma/migrations/20261127000000_calendar_busy`, `db/src/types.ts`, `db/src/repository.ts`, `web/lib/shared/weekly-availability.ts`, `web/lib/server/planning.ts`, `api/calendar/busy` |
| 캘린더 일정 제외 (#93) | `PUT /api/calendar/busy {busy: [{start, end}]}`(최대 1,000개, 구간 규칙은 날짜 구간 입력과 같음)로 캘린더의 바쁜 구간을 통째로 교체(바뀐·취소된 일정 반영) + 재계획, 응답 `{busy, schedule}`, `GET`은 `{busy}`. 가용시간(`availability_window`)과 따로 `calendar_busy_interval`에 저장해 서로 덮어쓰지 않고, 재계획 입력 `windows` = 가용시간 − 실행 중 배정 − 바쁜 구간(월 19~22시 + 20~21시 일정 → 19~20시·21~22시). 겹치는·가용시간 밖 일정도 그대로 저장. 저장+재계획 한 트랜잭션, 같은 값이어도 재계획, 데모 초기화 때 지움. Google 로그인·서버 측 FreeBusy 조회(#6·#87) 전이라 읽은 구간을 API로 받음 — 서버가 직접 읽게 되면 같은 서비스(`saveCalendarBusyAndReplan`)를 부름(`TODO(백엔드 파트)`). 화면 표시(`schedule.windows`는 입력 가용시간 그대로)는 `TODO(프론트 파트)` | `db/prisma/schema.prisma`, `db/prisma/migrations/20261127000000_calendar_busy`, `db/src/types.ts`, `db/src/repository.ts`, `web/lib/shared/weekly-availability.ts`, `web/lib/server/planning.ts`, `api/calendar/busy` |
| 핵심 충돌 선택 (#101) | 스케줄러(#140)가 최종 동률인 두 핵심 과업의 두 안(`conflict.options`, [0] 기본안·[1] 교환안)을 돌려주면 재계획은 그 쌍(순서 무관)에 저장된 선택대로 남길 과업이 배정된 안의 배정·보류를 저장하고, 선택이 없으면 기본안. 충돌은 `core_conflict`(사용자당 하나, 재계획마다 교체, 같은 두 과업이면 `conflict_id` 유지)에, 선택은 `core_conflict_choice`(정렬한 쌍 → 남길 과업, 덮어쓰기)에 저장. 조회·재계획 응답의 `schedule.core_conflict = {conflict_id, task_ids, chosen_task_id, options[{keep_task_id, hold_task_id, task, held_task, blocks, holds}]}`(없으면 null) — 통상 보류(`holds`)와 구분. `POST /api/core-conflict/choice {conflict_id, keep_task_id}` → 선택 저장 + 재계획 한 트랜잭션, 200 `{conflict_id, keep_task_id, applied, schedule}`. 지난·없는 충돌 409 `CONFLICT_STALE`, 두 과업이 아니면 400 `NOT_IN_CONFLICT`, 같은 요청 재전송·다른 안으로 바꾸기 가능. 고른 순간의 미리보기를 그대로 쓰지 않고 지금 시각으로 다시 계산(그사이 동률이 아니게 되면 `applied: false`, 선택은 남아 같은 충돌이 다시 나면 적용). 보류된 과업은 잔여율·메모 그대로(보류 ≠ 삭제). Task FK 없음(과업 있는 과목은 지울 수 없음), 데모 초기화 때 지움. 화면은 `TODO(프론트 파트)` | `db/prisma/schema.prisma`, `db/prisma/migrations/20261127010000_core_conflict`, `db/src/types.ts`, `db/src/repository.ts`, `web/lib/server/views.ts`, `web/lib/server/planning.ts`, `web/lib/server/http.ts`, `api/core-conflict/choice` |
| 동시성 (#84) | 같은 사용자의 쓰기는 트랜잭션 수준 advisory 잠금 `(0x5357414E, hashtext(ownerId))`으로 직렬화, 잠금 대기 5초(초과 시 409)·트랜잭션 15초·연결 대기 5초, 격리 수준 READ COMMITTED 유지. 재계획 입력을 바꾸는 쓰기 메서드(계획 추가·가용시간·배정·타이머·수행률·초기화·과목 수정·삭제)와 추가 요청 접수·완료 표시는 단독 호출 때도 스스로 잠금, 메모 수정·과목 등록·원문 저장·추가 요청 실패 표시·조회는 잠금 없음. 가용시간 변경은 저장과 재계획을 한 트랜잭션으로 | `db/src/lock.ts`, `db/src/repository.ts`, `web/lib/server/planning.ts` |
| 입력 상한 | 붙여넣기 50,000자, 가용시간 한 번에 500구간(날짜 구간 입력)·요일별 시간 168개 | `api/courses/[courseId]/sources`, `api/availability` |
| 에이전트 운영 | 출력 검증 실패 시 재시도 없음 | `agent/src/validated.ts` |
| 에이전트 호출 상한 (#85) | 사용자당 최근 1시간 LLM 호출(진행 중 포함) 30회, `AGENT_CALL_LIMIT_PER_HOUR`로 조정(0이면 끔), 넘으면 LLM을 부르지 않고 429 `RATE_LIMITED`(`Retry-After` = 창 안 가장 오래된 호출이 빠지는 시각까지). 로그인 사용자(#87)마다 세므로 **서비스 전체 상한은 없음**. LLM 호출 전에 `agent_call`에 진행 중 행을 사용자별 advisory 잠금 `(0x53574143, hashtext(user))` 안에서 확인과 함께 INSERT하고 끝나면 결과를 채움 — 동시 요청이 함께 통과하지 못하고, `maxDuration`(300초)에 걸려 강제 종료된 호출도 진행 중 행으로 남아 셈. 세는 것은 실제 LLM 호출만(Gemini의 자료 해석 3단계): 규칙 기반 최초 과업·mock은 로그만, 입력 거부(`AGENT_INPUT`)·모델 없이 끝난 성공(usage 없음)은 끝난 뒤 상한에서 뺌. 연결 실패·시간 초과는 셈(502 `AGENT_UNAVAILABLE`·504 `AGENT_TIMEOUT`). 자료 제출은 원문 저장 전에 상한을 먼저 확인. 호출마다 로그 한 줄(단계·시간·성공 여부·에러 종류·토큰 수, 원문·키 없음). 데모 초기화는 기록을 지우지 않음 | `db/prisma/migrations/20261128040000_agent_call`, `db/src/lock.ts`, `db/src/repository.ts`, `web/lib/server/agent-guard.ts`, `web/lib/server/repo.ts`, `web/lib/server/planning.ts`, `web/lib/server/http.ts` |
| 배포 | 인스턴스당 DB 연결 풀 기본 5 (`DATABASE_POOL_MAX`) | `db/src/client.ts` |

## 7. 참고: 두 기획 문서의 관계
`AI 시험기간 학습 스케줄러 — 서비스 기획 초안.md`는 이전 초안이고, `SWAN 서비스 전체 명세.md`가 회의 결론·후속 정정(U1~U5)을 반영한 최신 기준입니다. 충돌하면 명세를 따릅니다. 이 저장소에는 명세만 `docs/spec/`에 넣었습니다.
