# 스테이징 배포 (Vercel + 서버 Postgres)

사용자 테스트용 스테이징 환경을 만드는 순서입니다. 저장소에는 설정 파일만 있고, **계정·프로젝트 생성은 팀장이 아래 순서대로 한 번** 진행합니다.

## 1. 구성

```
GitHub main ──push──▶ Vercel (서울 icn1) : apps/web 빌드·배포 ──풀링 연결──▶ 서버 Postgres
          └──push──▶ GitHub Actions : prisma migrate deploy ──직접 연결──▶ 서버 Postgres
```

| 항목 | 설정 위치 | 내용 |
| --- | --- | --- |
| 웹 앱 | `apps/web/vercel.json` | 함수 실행 지역 `icn1`(서울) |
| DB 마이그레이션 | `.github/workflows/migrate-staging.yml` | main에 Prisma 관련 변경(`packages/db/prisma/**` 등)이 머지되면 실행. 수동 실행도 가능 |
| Prisma 연결 | `packages/db/prisma7.config.ts`, `packages/db/src/client.ts` | 마이그레이션 = 직접 연결(`DIRECT_URL`), 앱 = 풀링 연결(`DATABASE_URL`) |

**왜 연결 주소가 두 개인가:** Vercel 함수는 요청마다 짧게 떠서 DB 연결을 많이 만듭니다. 그래서 앱은 DB 앞의 풀러(pooler)를 거치는 주소를 쓰고, 스키마를 바꾸는 마이그레이션은 풀러를 거치지 않는 직접 연결을 씁니다.

## 2. DB 서비스 고르기

**권장: Supabase (서울 리전).** Vercel 함수가 서울(icn1)에서 실행되므로 DB도 서울에 두는 것이 가장 빠릅니다.
Neon은 서울·도쿄 리전이 없어(가장 가까운 곳이 싱가포르) 쿼리마다 왕복 지연이 생깁니다. 무료 플랜 조건 등은 가입 시점에 각 서비스에서 확인하세요.

## 3-A. Supabase 만들기 (권장)
1. https://supabase.com 가입 → **New project**
   - Region: **Northeast Asia (Seoul)** · DB 비밀번호는 팀 비밀 채널에 보관
2. 프로젝트 화면 상단 **Connect** → 연결 주소 두 개를 복사
   - **Transaction pooler** (포트 `6543`) → 앱용 `DATABASE_URL`
   - **Session pooler** (포트 `5432`, 호스트가 `...pooler.supabase.com`) → 마이그레이션용 `DIRECT_URL`
     - "Direct connection"(`db.<ref>.supabase.co`)은 IPv6 전용이라 GitHub Actions(IPv4)에서 접속이 안 됩니다. 마이그레이션에는 Session pooler를 씁니다.
3. 주소의 `[YOUR-PASSWORD]`를 실제 비밀번호로 바꿉니다.
4. **암호화(TLS) 설정** — Supabase가 주는 주소에는 `sslmode`가 없어 그대로 쓰면 암호화 없이 연결될 수 있습니다.
   - Database Settings → **Enforce SSL** 켜기
   - 앱용 `DATABASE_URL` 끝에 `?sslmode=require&uselibpqcompat=true` 추가
     (앱이 쓰는 node-postgres는 `sslmode=require`만 쓰면 인증서 검증까지 하는 모드로 해석해, Supabase 인증서 체인에서 실패할 수 있습니다. `uselibpqcompat=true`는 표준 Postgres와 같은 의미 = "암호화는 하되 인증서 검증은 생략"으로 맞춥니다)
   - 마이그레이션용 `DIRECT_URL` 끝에 `?sslmode=require` 추가
   - ⚠️ 이 조합은 아직 실제 Supabase에서 확인하지 않았습니다. **첫 배포 후 6절 확인 절차에서 꼭 검증**하세요.

> 참고
> - Supabase의 Prisma 안내는 6543 주소에 `?pgbouncer=true`를 붙이라고 하지만, 이는 Prisma 엔진이 이름 붙은 prepared statement를 쓸 때의 설정입니다. 우리 앱(`@prisma/adapter-pg`)은 이름 없는 문장만 쓰므로 붙이지 않습니다.
> - 문제가 있으면 앱의 `DATABASE_URL`도 Session pooler 주소로 바꾸면 됩니다.

## 3-B. Neon 만들기 (대안)
1. https://neon.com 가입 → **New project** · Region: **AWS Asia Pacific (Singapore)** (서울 없음)
2. **Connect** 창에서
   - **Connection pooling 켬** (호스트에 `-pooler`) → `DATABASE_URL`
   - **Connection pooling 끔** → `DIRECT_URL`
3. Neon 주소에는 `sslmode=require`가 이미 들어 있습니다 (Neon 인증서는 공인 인증서라 검증 모드로도 동작).
4. Vercel의 Neon 연동(Integration)을 쓰면 Vercel에 `DATABASE_URL`(풀링)과 `DATABASE_URL_UNPOOLED`(직접)가 자동으로 들어갑니다. `prisma7.config.ts`는 `DATABASE_URL_UNPOOLED`도 직접 연결 주소로 받으므로 그대로 쓰면 됩니다.
   - 연동할 때 환경은 **Production만** 선택하고, **Preview 배포마다 DB 브랜치를 만드는 옵션은 끄세요.** 그 브랜치에는 마이그레이션 워크플로가 적용되지 않아 Preview가 옛 스키마로 돌게 됩니다.

> 구현 메모: Neon 공식 안내는 `@prisma/adapter-neon`을 권장하지만, 우리는 로컬·Supabase·Neon에서 같은 코드가 돌도록 `@prisma/adapter-pg`(일반 TCP 연결)를 씁니다. Vercel 함수는 Node 런타임이라 TCP 연결이 가능합니다.

## 4. 처음 한 번: 스테이징 DB에 테이블 만들기
GitHub Actions를 기다리지 않고 로컬에서 바로 적용할 수도 있습니다.
```bash
# 셸에 직접 넣은 값이 루트 .env보다 우선합니다
DIRECT_URL='<스테이징 직접 연결 주소>' pnpm db:migrate:deploy

# (선택) 데모 데이터 — 데모 사용자의 기존 데이터를 지우고 예시를 넣습니다
DATABASE_URL='<스테이징 풀링 주소>' DIRECT_URL='<스테이징 직접 연결 주소>' pnpm db:seed
```

## 5. Vercel 만들기
1. https://vercel.com 가입 → **Add New → Project** → GitHub의 `swan` 저장소 Import
2. 설정
   - **Root Directory: `apps/web`** (모노레포. `apps/web/vercel.json`이 이 위치에서 읽힙니다)
   - Framework: Next.js (자동 인식) · Install/Build Command는 기본값 그대로
     - 루트의 `packageManager`(pnpm)와 `pnpm-workspace.yaml`을 보고 저장소 루트에서 `pnpm install`을 실행합니다. 이때 `packages/db`의 `postinstall`이 Prisma Client를 생성합니다.
   - "Include files outside of the Root Directory"가 켜져 있어야 합니다 (기본값: 켜짐). `packages/*`를 함께 빌드합니다.
   - Settings → General → **Node.js Version: 22.x**
3. **Environment Variables** (아래 8절 표) 입력 → Deploy
4. Settings → Functions에서 Region이 `icn1`(Seoul)인지 확인
5. **Settings → Deployment Protection → Vercel Authentication 켜기 (권장).**
   팀이 점검하는 동안 켜 두고, 참가자에게 열 때 끕니다. 켜 두면 참가자도 Vercel 계정이 있어야 들어올 수 있습니다.
   운영 빌드에서는 로그인(#87)이 언제나 필수이고 `POST /api/demo/reset`은 404입니다.
6. **Supabase라면 Data API를 끄세요** (Project Settings → Data API, 화면 이름은 바뀔 수 있음). 앱은 DB에 직접 연결하므로 쓰지 않습니다.
   켜 두면 Prisma가 만든 테이블에는 행 수준 보안(RLS)이 없어, 공개용 키(anon key)만 알아도 이메일·학습 기록을 읽을 수 있습니다.

**Preview 배포 주의:** PR마다 생기는 Preview 배포가 스테이징 DB를 같이 쓰면, 아직 머지되지 않은 코드가 스테이징 데이터를 바꿉니다. 환경변수는 **Production에만** 넣는 것을 권장합니다 (Preview에서는 DB 기능이 동작하지 않음).

## 6. GitHub Actions: main 머지 시 마이그레이션
1. GitHub 저장소 → Settings → Secrets and variables → Actions → **New repository secret**
   - 이름 **`STAGING_DIRECT_URL`**, 값 = 스테이징 직접 연결 주소 (Supabase는 Session pooler 주소)
2. 이후 Prisma 관련 파일(`packages/db/prisma/**`, `prisma7.config.ts`, 의존성 버전)이 바뀐 PR이 main에 머지되면 `Migrate staging DB` 워크플로가 `prisma migrate deploy`를 실행합니다.
   - Actions 탭 → Migrate staging DB → **Run workflow**로 수동 실행도 가능합니다.
   - 시크릿이 없으면 경고만 남기고 건너뜁니다 (실패하지 않음).

**배포 순서 주의:** main 머지 시 Vercel 배포와 마이그레이션이 동시에 시작됩니다. 새 코드가 마이그레이션보다 먼저 올라가면 잠깐 오류가 날 수 있습니다. 스키마를 바꾸는 PR은 **기존 코드와 함께 동작하는 방향(열 추가 먼저, 삭제는 나중)**으로 나누는 것을 권장합니다.

### 첫 배포 후 확인
```bash
curl https://<배포 주소>/api/health      # {"ok":true,...}
curl https://<배포 주소>/api/courses     # 401 UNAUTHENTICATED (200이면 안 됨). 500이면 DATABASE_URL 확인
```
그다음 브라우저에서 초대 링크로 Google 로그인하고 S01 → 계획 생성 → S04 타이머 → 수행률 기록까지 한 번 진행합니다.
Supabase에서 **Enforce SSL**을 켰다면 암호화되지 않은 연결은 거부되므로, 위 확인이 통과하면 앱과 마이그레이션 모두 TLS로 연결된 것입니다.
`self-signed certificate` 류의 오류가 나면 `DATABASE_URL`의 TLS 옵션(3-A의 4번)을 다시 확인하세요.

## 7. 사용자 테스트 기간 운영 (#237, #239)
명령은 `DATABASE_URL='<운영 DB 풀링 주소>' pnpm --filter @swan/web beta <명령>` 형식이고, 실행하면 어느 DB인지 먼저 보여 줍니다.

| 언제 | 명령 |
| --- | --- |
| 하루 한 번 (학습 기록 백업) | `export backup-날짜.json` — 가명. 메모·붙여넣은 원문은 `--with-text`를 줄 때만. **복원용 전체 백업은 아니므로** DB 서비스의 백업도 따로 확인 |
| 참가자가 "오류 번호 XXXXXXXX"를 알려 줌 | `errors` — 경로·시각·종류. 자세한 내용은 Vercel 로그에서 같은 번호로 검색 |
| LLM 사용량 확인 | `usage` |
| 참가자가 삭제를 요청 | `delete-user 이메일 --yes 이메일` — 되돌릴 수 없음 |

`GET /api/health`는 DB에 닿으면 200과 마지막 마이그레이션 이름(`last_migration`)을, 3초 안에 못 닿거나 실패한 마이그레이션이 있으면 503을 돌려줍니다. 배포 뒤 `last_migration`이 `packages/db/prisma/migrations`의 마지막 폴더 이름과 같은지 비교하세요. 내보낸 파일은 저장소에 커밋하지 마세요.

## 8. 환경변수 목록

| 이름 | 어디에 | 값 | 필수 |
| --- | --- | --- | --- |
| `DATABASE_URL` | Vercel (Production) | 스테이징 **풀링** 연결 주소 (Supabase Transaction pooler + TLS 옵션 / Neon `-pooler`) | 필수 |
| `DATABASE_POOL_MAX` | Vercel (Production) | `3` (인스턴스당 연결 수. Vercel Fluid compute는 한 인스턴스가 여러 요청을 처리하므로 1보다 조금 크게) | 권장 |
| `STAGING_DIRECT_URL` | GitHub Secrets (Repository secret) | 스테이징 **직접** 연결 주소 (Supabase Session pooler + `?sslmode=require` / Neon 풀링 끈 주소) | 마이그레이션 자동화 시 필수 |
| `DATABASE_URL_UNPOOLED` | Vercel (Neon 연동이 자동 생성) | Neon 직접 연결 주소. 앱 실행에는 쓰지 않음 | — |
| `LLM_PROVIDER`, `GEMINI_API_KEY` | Vercel (Production) | `gemini`와 키. 비우면 자료 해석이 **고정 예시(mock)** 로 나와 테스트가 안 됨 | 사용자 테스트 시 필수 |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI` | Vercel (Production) | Google 로그인(#261)과 캘린더 연동이 함께 씀. 만드는 순서는 9절. `GOOGLE_REDIRECT_URI` = `https://<배포 주소>/api/calendar/google/callback` (로그인 콜백은 여기서 출처만 가져와 씀) | **필수** (없으면 아무도 로그인 못 함) |
| `GOOGLE_TOKEN_KEY` | Vercel (Production) | 캘린더 토큰 암호화 키. `openssl rand -base64 32`로 만들고 바꾸지 말 것 | 캘린더 연동 시 필수 |
| `SWAN_SIGNUP_CODE` | Vercel (Production) | 참가자 가입 코드. 8자 이상 영문·숫자. 비우거나 짧으면 **새 가입이 닫힘** (이미 가입한 사람은 로그인됨). 초대 링크: `https://<배포 주소>/login?code=<가입 코드>` | 가입을 받으려면 필수 |
| `SWAN_SIGNUP_LIMIT` | Vercel (Production) | 가입 인원 상한 (예: `50`). 차면 새 가입이 자동으로 닫힘. 숫자가 아니면 닫힘. 공개 게시판에 올릴 때 꼭 정하기 | 권장 |
| `AGENT_CALL_LIMIT_PER_HOUR` | Vercel (Production) | 로그인 사용자 **한 명당** 시간당 자료 해석 횟수 (기본 30). 서비스 전체 상한은 없으므로 참가자 수 × 이 값으로 Gemini 한도를 가늠 | 선택 |

로컬 개발용 `.env`(`DATABASE_URL`, `DIRECT_URL`, `TEST_DATABASE_URL`)는 `docs/02-dev-environment.md` 참고.

## 9. Google 로그인·캘린더 설정 (#261, #210)
Google Cloud 콘솔(https://console.cloud.google.com)에서 **프로젝트 소유자가 한 번** 합니다. 메뉴 이름은 바뀔 수 있습니다.
배포 주소가 정해진 뒤에 하세요.

1. 새 프로젝트를 만들고(예: `swan-beta`), **APIs & Services → Library**에서 **Google Calendar API**를 켭니다.
2. **Google Auth Platform**(OAuth 동의 화면)을 시작합니다: 앱 이름 `SWAN`, 지원 이메일, Audience는 **External**.
3. **Data Access**에서 범위를 더합니다: `openid`, `.../auth/userinfo.email`, `.../auth/calendar.readonly`.
4. **Clients → Create client → Web application**. **Authorized redirect URIs**에 두 개를 글자 그대로 넣습니다.
   - `https://<배포 주소>/api/auth/google/callback` (로그인)
   - `https://<배포 주소>/api/calendar/google/callback` (캘린더)
   - 로컬에서도 확인하려면 `http://localhost:3000/api/auth/google/callback`, `http://localhost:3000/api/calendar/google/callback`도
5. 나온 클라이언트 ID·비밀값을 Vercel 환경변수에 넣고 다시 배포합니다. 채팅이나 이슈에 붙여 넣지 마세요.
6. **Audience → Publish app**으로 **In production**으로 바꿉니다.
   - Testing 상태로 두면 캘린더를 연결할 사람을 한 명씩 등록해야 하고, 캘린더 연결이 **7일마다** 끊깁니다.
   - 심사(verification)는 신청하지 않아도 됩니다. 로그인은 이메일 범위만 써서 제한이 없습니다.
   - 캘린더는 심사 전이라 "확인되지 않은 앱" 경고가 뜨고, **프로젝트를 통틀어 100명**까지만 연결할 수 있습니다(초기화되지 않음).

### 링크를 돌리기 전에 확인
- 카카오톡·에브리타임 같은 **앱 안 브라우저에서는 Google이 로그인을 막습니다.** 로그인 화면이 이를 알아보고 외부 브라우저로 안내하지만, 앱마다 동작이 달라 실제 폰으로 확인해야 합니다: 카카오톡(Android·iPhone), 에브리타임(Android·iPhone).
- 학교 Google 계정은 학교 관리자가 외부 앱을 막았을 수 있습니다. 막히면 개인 Gmail을 쓰도록 안내하세요.
- 게시판에 올릴 때는 `SWAN_SIGNUP_LIMIT`을 먼저 정하세요. 가입 코드가 든 링크는 본 사람 누구나 쓸 수 있습니다.
