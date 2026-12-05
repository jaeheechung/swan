# 배포 (Vercel + Supabase)

사용자 테스트용 운영 환경을 만들고 배포하는 순서입니다. 저장소에는 설정 파일만 있고, **계정·프로젝트 생성은 저장소 소유자(재희)가 아래 순서대로 한 번** 진행합니다.

## 1. 구성

```
작업 브랜치 ──PR──▶ main (CI만, 배포 안 함)
                     └──릴리스 PR──▶ release ──▶ Vercel Production (서울 icn1)
                                                  1. 앱 빌드
                                                  2. prisma migrate deploy ──직접 연결──▶ Supabase (서울)
                                                  3. 새 버전으로 전환 ──────풀링 연결──▶ Supabase (서울)
```

| 항목 | 설정 위치 | 내용 |
| --- | --- | --- |
| 웹 앱 | `apps/web/vercel.json` | 함수 실행 지역 `icn1`(서울), `release` 브랜치만 배포 |
| 빌드 + DB 마이그레이션 | `apps/web/scripts/vercel-build.sh` | 운영 배포에서만 빌드 뒤 마이그레이션. 실패하면 배포도 실패 |
| 마이그레이션 검사 | `packages/db/scripts/check-migrations.ts` (CI) | PR에 삭제·이름 변경 등이 있으면 실패 (6절) |
| Prisma 연결 | `packages/db/prisma7.config.ts`, `packages/db/src/client.ts` | 마이그레이션 = 직접 연결(`DIRECT_URL`), 앱 = 풀링 연결(`DATABASE_URL`) |

별도 스테이징은 두지 않습니다. 참가자에게 열기 전까지 운영 환경에서 점검하고, 연 뒤에는 로컬에서 확인합니다.

**플랜** (사용자 테스트 기간. 2026-12-03에 각 서비스 문서로 확인했고, 가입할 때 다시 확인하세요)

| 서비스 | 플랜 | 언제 | 이유 |
| --- | --- | --- | --- |
| Vercel | Pro 1석 ($20/월) | 첫 배포 때 | Hobby는 비공개 저장소의 협업을 지원하지 않아, 팀 소유자가 아닌 사람이 작성한 커밋의 배포를 막음 |
| Supabase | Free → Pro ($25/월부터) | 참가자에게 열기 직전에 전환 | Free는 자동 백업이 없고 1주 미사용 시 정지. Pro는 매일 백업, 7일 보관 |

**왜 연결 주소가 두 개인가:** Vercel 함수는 요청마다 짧게 떠서 DB 연결을 많이 만듭니다. 그래서 앱은 DB 앞의 풀러(pooler)를 거치는 주소를 쓰고, 스키마를 바꾸는 마이그레이션은 풀러를 거치지 않는 직접 연결을 씁니다.

## 2. DB 서비스 고르기

**권장: Supabase (서울 리전).** Vercel 함수가 서울(icn1)에서 실행되므로 DB도 서울에 두는 것이 가장 빠릅니다.
Neon은 서울·도쿄 리전이 없어(가장 가까운 곳이 싱가포르) 쿼리마다 왕복 지연이 생깁니다.
Supabase는 **Postgres로만** 씁니다. 로그인은 앱의 Google 로그인(#261)이 맡으므로 Supabase Auth·Data API는 쓰지 않습니다.

## 3-A. Supabase 만들기 (권장)
1. https://supabase.com 가입 → **New project**
   - Region: **Northeast Asia (Seoul)** · DB 비밀번호는 팀 비밀 채널에 보관
2. 프로젝트 화면 상단 **Connect** → 연결 주소 두 개를 복사
   - **Transaction pooler** (포트 `6543`) → 앱용 `DATABASE_URL`
   - **Session pooler** (포트 `5432`, 호스트가 `...pooler.supabase.com`) → 마이그레이션용 `DIRECT_URL`
     - "Direct connection"(`db.<ref>.supabase.co`)은 IPv6 전용이라 IPv4만 되는 곳에서 접속이 안 됩니다. 마이그레이션에는 Session pooler를 씁니다.
3. 주소의 `[YOUR-PASSWORD]`를 실제 비밀번호로 바꿉니다.
4. **암호화(TLS) 설정** — Supabase가 주는 주소에는 `sslmode`가 없어 그대로 쓰면 암호화 없이 연결될 수 있습니다.
   - Database Settings → **Enforce SSL** 켜기
   - 앱용 `DATABASE_URL` 끝에 `?sslmode=require&uselibpqcompat=true` 추가
     (앱이 쓰는 node-postgres는 `sslmode=require`만 쓰면 인증서 검증까지 하는 모드로 해석해, Supabase 인증서 체인에서 실패할 수 있습니다. `uselibpqcompat=true`는 표준 Postgres와 같은 의미 = "암호화는 하되 인증서 검증은 생략"으로 맞춥니다)
   - 마이그레이션용 `DIRECT_URL` 끝에 `?sslmode=require` 추가
   - ⚠️ 이 조합은 아직 실제 Supabase에서 확인하지 않았습니다. **첫 배포 후 5절 확인 절차에서 꼭 검증**하세요.

5. **Data API를 끄세요** (Project Settings → Data API, 화면 이름은 바뀔 수 있음). 켜 두면 Prisma가 만든 테이블에는 행 수준 보안(RLS)이 없어,
   공개용 키(anon key)만 알아도 이메일·학습 기록을 읽을 수 있습니다.

> 참고
> - Supabase의 Prisma 안내는 6543 주소에 `?pgbouncer=true`를 붙이라고 하지만, 이는 Prisma 엔진이 이름 붙은 prepared statement를 쓸 때의 설정입니다. 우리 앱(`@prisma/adapter-pg`)은 이름 없는 문장만 쓰므로 붙이지 않습니다.
> - 문제가 있으면 앱의 `DATABASE_URL`도 Session pooler 주소로 바꾸면 됩니다.

## 3-B. Neon 만들기 (대안)
1. https://neon.com 가입 → **New project** · Region: **AWS Asia Pacific (Singapore)** (서울 없음)
2. **Connect** 창에서
   - **Connection pooling 켬** (호스트에 `-pooler`) → `DATABASE_URL`
   - **Connection pooling 끔** → `DIRECT_URL`
3. Neon 주소에는 `sslmode=require`가 이미 들어 있습니다 (Neon 인증서는 공인 인증서라 검증 모드로도 동작).
4. Vercel의 Neon 연동(Integration)을 쓰면 Vercel에 `DATABASE_URL`(풀링)과 `DATABASE_URL_UNPOOLED`(직접)가 자동으로 들어갑니다.
   - 연동할 때 환경은 **Production만** 선택하고, **Preview 배포마다 DB 브랜치를 만드는 옵션은 끄세요.** Preview 빌드는 마이그레이션을 하지 않습니다.
   - 운영 빌드는 `DIRECT_URL`을 요구하므로 `DATABASE_URL_UNPOOLED`와 같은 값으로 따로 넣으세요.

> 구현 메모: Neon 공식 안내는 `@prisma/adapter-neon`을 권장하지만, 우리는 로컬·Supabase·Neon에서 같은 코드가 돌도록 `@prisma/adapter-pg`(일반 TCP 연결)를 씁니다. Vercel 함수는 Node 런타임이라 TCP 연결이 가능합니다.

## 4. DB 테이블 만들기
첫 운영 배포가 테이블을 만들므로 따로 할 일은 없습니다. Vercel을 연결하기 전에 DB 연결만 먼저 확인하고 싶을 때는 로컬에서 적용할 수 있습니다.
```bash
# 셸에 직접 넣은 값이 루트 .env보다 우선합니다
DIRECT_URL='<운영 직접 연결 주소>' pnpm db:migrate:deploy
```
⚠️ 운영 DB에는 `pnpm db:seed`·`pnpm db:reset`을 실행하지 마세요.

## 5. Vercel 만들기
1. **저장소 소유자 계정**으로 https://vercel.com 가입 → **Add New → Project** → GitHub의 `swan` 저장소 Import (개인 저장소라 다른 팀원은 연결할 수 없음)
2. 설정
   - **Root Directory: `apps/web`** (모노레포. `apps/web/vercel.json`이 이 위치에서 읽힙니다)
   - Framework: Next.js (자동 인식) · Install Command는 기본값 그대로. Build Command는 `vercel.json`이 정합니다.
     - 루트의 `packageManager`(pnpm)와 `pnpm-workspace.yaml`을 보고 저장소 루트에서 `pnpm install`을 실행합니다. 이때 `packages/db`의 `postinstall`이 Prisma Client를 생성합니다.
   - "Include files outside of the Root Directory"가 켜져 있어야 합니다 (기본값: 켜짐). `packages/*`를 함께 빌드합니다.
   - Settings → General → **Node.js Version: 22.x**
   - 환경변수를 넣기 전이라 Import 직후의 첫 배포는 실패할 수 있습니다. 무시하고 다음으로 가세요.
3. **Pro로 전환**하고 팀 설정에서 **새 커밋 작성자 자동 승인(Auto Approval)을 끕니다.** 켜 두면 다른 팀원의 커밋 때문에 유료 좌석이 늘 수 있습니다. 지출 한도 설정도 확인합니다.
4. Settings → Environments → **Production → Branch Tracking을 `release`로** 바꿉니다.
5. **Environment Variables** (8절 표)를 **Production에만** 넣습니다. "Enable access to System Environment Variables"는 켜 두세요. 꺼져 있으면 빌드가 실패합니다.
6. **Settings → Deployment Protection → Vercel Authentication을 "All Deployments"로** 켭니다.
   Standard Protection은 **운영 주소를 보호하지 않습니다.** 참가자에게 열 때 Standard로 낮춥니다.
   운영 빌드에서는 로그인(#87)이 언제나 필수이고 `POST /api/demo/reset`은 404입니다.
7. `release` 브랜치를 만들어 첫 배포를 시작합니다 (저장소 소유자가 한 번).
   Vercel이 커밋 작성자를 확인하므로 빈 커밋을 하나 얹습니다. `git config user.email`이 GitHub 계정에 등록된 이메일인지 먼저 보세요.
   ```bash
   git fetch origin && git switch --no-track -c release origin/main
   git commit --allow-empty -m "chore: 첫 운영 배포"
   git push -u origin release
   ```
8. Settings → Functions에서 Region이 `icn1`(Seoul)인지 확인합니다.
9. 9절대로 도메인을 연결하고 Google 설정을 한 뒤, 값을 환경변수에 넣고 다시 배포(Redeploy)합니다.

### 첫 배포 후 확인 (#86)
"All Deployments" 보호가 켜져 있으면 `curl`은 막힙니다. Vercel에 로그인한 브라우저에서 주소를 여세요.

- `/api/health` → `{"ok":true,...}`이고 `last_migration`이 `packages/db/prisma/migrations`의 마지막 폴더 이름과 같음
- `/api/courses` → 로그인 전에는 401 `UNAUTHENTICATED` (200이면 안 됨). 500이면 `DATABASE_URL` 확인
- Google 로그인 → S01(실라버스 PDF 포함) → 계획 생성 → S04 타이머 → 수행률 기록 → 재계획까지 한 번
- Supabase에서 **Enforce SSL**을 켰다면 암호화되지 않은 연결은 거부되므로, 위 확인이 통과하면 앱과 마이그레이션 모두 TLS로 연결된 것입니다.
  `self-signed certificate` 류의 오류가 나면 `DATABASE_URL`의 TLS 옵션(3-A의 4번)을 다시 확인하세요.

## 6. 릴리스: main → release
1. GitHub에서 **base `release` ← compare `main`** PR을 만들고 CI 통과를 확인합니다.
2. 마이그레이션이 들어 있으면 로컬 DB에서 먼저 적용해 보고, 머지 직전에 백업(7절)을 뜹니다.
3. **저장소 소유자가 "Create a merge commit"으로 머지합니다.** squash·rebase를 쓰면 두 브랜치 이력이 갈라집니다.
   - ⚠️ 병합 커밋의 작성자만 확인한다는 것은 아직 실제로 확인하지 않은 가정입니다. 배포가 막히면 해당 팀원의 좌석을 추가합니다.
4. 배포가 끝나면 `/api/health`의 `last_migration`을 확인합니다.

- **언제:** 테스트 기간에는 이용이 적은 시간에 하루 한 번까지. 긴급 수정은 예외입니다.
- **긴급 수정:** main에 아직 내보내면 안 되는 변경이 있으면 `release`에서 브랜치를 따 `release`로 PR을 올리고, 같은 수정을 `main`에도 PR로 넣습니다.

### 마이그레이션 규칙
빌드 → 마이그레이션 → 전환 순서라서, 전환 전 잠깐과 롤백 뒤에는 **이전 코드가 새 스키마로** 돕니다. 그래서 추가만 합니다.
- CI가 PR의 새 마이그레이션에서 삭제(`DROP TABLE/COLUMN/TYPE`), 이름 변경, 열 형식 변경, 데이터 삭제, 필수 열로 변경, 기본값 없는 필수 열 추가를 찾으면 실패합니다. 정규식 검사라 전부 잡지는 못하니 리뷰에서도 봅니다.
- 이미 머지된 마이그레이션 파일은 고치지 않고, 지우거나 폴더 이름을 바꾸지도 않습니다. 고치면 적용된 DB에서는 이름만 보고 건너뛰어 오류 없이 반영되지 않고, 이름을 바꾸면 새 마이그레이션으로 보고 다시 적용하다 실패합니다(#275). CI가 막습니다.
- 팀이 합의한 예외는 마이그레이션 파일에 `-- allow-unsafe-migration: 이유`를 적습니다. 테스트 기간에는 쓰지 않습니다.
- 로컬에서 미리 검사: `pnpm --filter @swan/db check:migrations origin/main` (커밋한 파일만 봄)

### 문제가 생기면
- **코드 문제:** Vercel → Deployments → 이전 배포에서 **Instant Rollback**. 롤백하면 자동 전환이 꺼지므로, 고친 배포는 직접 **Promote**해야 참가자에게 보입니다.
- **DB 문제:** 롤백은 DB를 되돌리지 않습니다. 고치는 마이그레이션을 새로 추가합니다.
- **마이그레이션이 중간에 실패:** 배포가 실패하고, 실패 기록이 남아 다음 마이그레이션이 막히며 `/api/health`가 503이 됩니다. DB 상태를 확인한 뒤 `DIRECT_URL='<운영 직접 연결 주소>' pnpm --filter @swan/db exec prisma migrate resolve --rolled-back <이름>`으로 풀고 다시 배포합니다.

## 7. 사용자 테스트 기간 운영 (#237, #239)
명령은 `DATABASE_URL='<운영 DB 풀링 주소>' pnpm --filter @swan/web beta <명령>` 형식이고, 실행하면 어느 DB인지 먼저 보여 줍니다.

| 언제 | 명령 |
| --- | --- |
| 하루 한 번 (학습 기록 백업) | `export backup-날짜.json` — 가명. 메모·붙여넣은 원문은 `--with-text`를 줄 때만. **복원용 전체 백업은 아니므로** DB 서비스의 백업도 따로 확인 |
| 참가자가 "오류 번호 XXXXXXXX"를 알려 줌 | `errors` — 경로·시각·종류. 자세한 내용은 Vercel 로그에서 같은 번호로 검색. **로그는 Pro 1일(Hobby 1시간)만 남으므로 받은 날 바로** |
| 주 1회 + 스키마가 바뀌는 릴리스 직전 (복원용 전체 백업) | 아래 `pg_dump` |
| LLM 사용량 확인 | `usage` |
| 참가자가 삭제를 요청 | `GOOGLE_TOKEN_KEY='<운영 키>' delete-user 이메일 --yes 이메일` — 되돌릴 수 없음. Google 캘린더를 연결한 사람이면 먼저 Google에 접근 권한 취소를 요청합니다(#281). 키가 없거나 취소가 실패해도 삭제는 하고 경고를 띄우니, 그때는 참가자에게 Google 계정 > 보안 > 서드 파티 연결(https://myaccount.google.com/connections)에서 SWAN을 지우도록 안내 |

`GET /api/health`는 DB에 닿으면 200과 마지막 마이그레이션 이름(`last_migration`)을, 3초 안에 못 닿거나 실패한 마이그레이션이 있으면 503을 돌려줍니다. 배포 뒤 `last_migration`이 `packages/db/prisma/migrations`의 마지막 폴더 이름과 같은지 비교하세요. 내보낸 파일은 저장소에 커밋하지 마세요.
참가자에게 연 뒤에는 외부 감시 서비스로 `/api/health`를 5분마다 확인하는 것을 권장합니다.

### 복원용 백업
Supabase Pro의 일일 백업은 7일만 남아 3주 테스트를 덮지 못합니다. 덤프를 따로 뜹니다 (`pg_dump`는 서버 Postgres와 같거나 높은 버전).
```bash
pg_dump '<운영 직접 연결 주소>' --schema=public --no-owner --no-privileges -Fc -f swan-날짜.dump
# 복구 연습: 로컬의 빈 DB에 (공개 전에 한 번 해 보기)
docker exec swan-db createdb -U swan swan_restore
pg_restore --clean --if-exists --no-owner --no-privileges -d postgresql://swan:swan@localhost:5433/swan_restore swan-날짜.dump
```
- 덤프에는 이메일·메모 등 개인정보가 들어 있습니다. 저장소 밖 안전한 곳에 두고, 연구가 끝나면 로컬 복원본까지 지웁니다. 참가자가 삭제를 요청하면 덤프에도 남아 있다는 점을 고려하세요.
- `GOOGLE_TOKEN_KEY`는 덤프와 다른 곳에 따로 보관합니다. 잃어버리면 복원해도 캘린더를 다시 연결해야 합니다.

## 8. 환경변수 목록

| 이름 | 어디에 | 값 | 필수 |
| --- | --- | --- | --- |
| `DATABASE_URL` | Vercel (Production) | 운영 **풀링** 연결 주소 (Supabase Transaction pooler + TLS 옵션 / Neon `-pooler`) | 필수 |
| `DIRECT_URL` | Vercel (Production) | 운영 **직접** 연결 주소 (Supabase Session pooler + `?sslmode=require` / Neon 풀링 끈 주소). 빌드 중 마이그레이션에만 씀 | 필수 (없으면 빌드 실패) |
| `DATABASE_POOL_MAX` | Vercel (Production) | `3` (인스턴스당 연결 수. Vercel Fluid compute는 한 인스턴스가 여러 요청을 처리하므로 1보다 조금 크게) | 권장 |
| `DATABASE_URL_UNPOOLED` | Vercel (Neon 연동이 자동 생성) | Neon 직접 연결 주소. 앱 실행에는 쓰지 않음 | — |
| `LLM_PROVIDER`, `GEMINI_API_KEY` | Vercel (Production) | `gemini`와 키. 비우면 자료 해석이 **고정 예시(mock)** 로 나와 테스트가 안 됨 | 사용자 테스트 시 필수 |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI` | Vercel (Production) | Google 로그인(#261)과 캘린더 연동이 함께 씀. 만드는 순서는 9절. `GOOGLE_REDIRECT_URI` = `https://<도메인>/api/calendar/google/callback` (로그인 콜백은 여기서 출처만 가져와 씀) | **필수** (없으면 아무도 로그인 못 함) |
| `GOOGLE_TOKEN_KEY` | Vercel (Production) | 캘린더 토큰 암호화 키. `openssl rand -base64 32`로 만들고 바꾸지 말 것(바꾸면 전원 재연결). **이 값이 있어야 캘린더 연동이 켜짐** — 베타부터 넣음 (9절) | 베타부터 필수 |
| `SWAN_CONTACT_EMAIL` | Vercel (Production) | 소개·개인정보처리방침에 보이는 문의 이메일. Google 동의 화면의 지원 이메일과 같은 값 | 브랜드 확인 전 필수 |
| `SWAN_SIGNUP_CODE` | Vercel (Production) | 참가자 가입 코드. 8자 이상 영문·숫자. 비우거나 짧으면 **새 가입이 닫힘** (이미 가입한 사람은 로그인됨). 초대 링크: `https://<배포 주소>/login?code=<가입 코드>` | 가입을 받으려면 필수 |
| `SWAN_SIGNUP_LIMIT` | Vercel (Production) | 가입 인원 상한 (예: `60`). 차면 새 가입이 자동으로 닫힘. 숫자가 아니면 닫힘. 미검증 캘린더의 100명 상한보다 넉넉히 낮게 (9절) | **필수** |
| `AGENT_CALL_LIMIT_PER_HOUR` | Vercel (Production) | 로그인 사용자 **한 명당** 시간당 자료 해석 횟수 (기본 30). 서비스 전체 상한은 없으므로 참가자 수 × 이 값으로 Gemini 한도를 가늠 | 선택 |

로컬 개발용 `.env`(`DATABASE_URL`, `DIRECT_URL`, `TEST_DATABASE_URL`)는 `docs/02-dev-environment.md` 참고.

## 9. 도메인과 Google 로그인·캘린더 (#261, #210)
**결정 (2026-12-05):** 베타(약 2주)는 **처음부터 캘린더를 켠 채** Google OAuth 앱을 **"In production + 미검증"** 상태로 엽니다.
Google의 "제한된 사용자(100명 미만)" 예외로 심사 없이 쓸 수 있습니다. 심사(브랜드 확인·캘린더 데이터 접근)는 베타 중에 신청하고,
승인되면 같은 프로젝트라 **경고 화면과 인원 상한이 자동으로 사라집니다**(코드·설정 변경 없음, 참가자 재연결 없음).
근거: [검증이 필요 없는 경우](https://support.google.com/cloud/answer/13464323) · [앱 사용자 범위 관리](https://support.google.com/cloud/answer/15549945)

| | 베타 (미검증) | 심사 승인 후 |
| --- | --- | --- |
| 로그인 (`openid`, 이메일) | 동작. 브랜드 확인 전에는 동의 화면에 앱 이름 대신 주소가 보일 수 있음 | 동의 화면에 SWAN 표시 |
| 캘린더 (`calendar.events.readonly`) | 동작. 연결할 때 **"확인되지 않은 앱" 경고 화면**, **프로젝트 전체 새 사용자 100명**까지 | 경고·상한 없음 |
| 켜는 방법 | `GOOGLE_CLIENT_ID`·`GOOGLE_CLIENT_SECRET`·`GOOGLE_REDIRECT_URI` + **`GOOGLE_TOKEN_KEY`** (없으면 캘린더 버튼이 꺼짐) | 그대로 |

**도메인은 베타 전에 정합니다.** 심사에는 소유한 도메인이 필요하고(`vercel.app`은 소유 확인이 사실상 어려움), 베타 중에 주소를 바꾸면
로그인 상태가 주소마다 따로라 **참가자 전원이 다시 로그인**해야 하고 초대 링크도 바뀝니다. 캘린더 연결은 서버에 저장돼 주소가 바뀌어도 남습니다.
**요청 권한도 베타 전에 확정합니다.** 승인 뒤 범위를 바꾸면 참가자가 다시 동의해야 합니다.

⚠️ **100명 상한 운영**
- 상한은 프로젝트 전체 기간 기준이고 **초기화하거나 바꿀 수 없습니다.** 경고 화면을 본 새 사용자마다 셉니다(경고만 보고 취소한 사람도 셀 수 있음).
- 팀원의 점검 계정도 셉니다. 점검은 계정 몇 개로만 합니다.
- `SWAN_SIGNUP_LIMIT`은 넉넉히 낮게(예: `60`) 둡니다.

**Testing과 In production:** 새 프로젝트의 기본값은 **Testing**입니다. Testing은 콘솔에 이메일로 등록한 사람(최대 100명)만 쓸 수 있고
**캘린더 연결이 7일마다 만료**됩니다. 베타는 반드시 **Publish app으로 In production**으로 바꿔서 엽니다(7일 만료 없음, 가입 코드로 누구나).

### 9-1. 도메인 (저장소 소유자)
1. 도메인을 삽니다 (연 1~2만 원). 이후 Google 설정의 주소는 모두 이 도메인으로 씁니다.
2. Vercel → Settings → **Domains**에 도메인을 추가하고, 안내대로 도메인 업체의 DNS에 레코드를 넣습니다.
3. https://search.google.com/search-console 에서 **도메인 속성**으로 추가하고 DNS TXT 레코드로 소유를 확인합니다.
   - 반드시 **아래 Google Cloud 프로젝트의 소유자(또는 편집자) 계정**으로 확인해야 합니다.

### 9-2. Google Cloud 프로젝트와 로그인 (저장소 소유자)
Google Cloud 콘솔(https://console.cloud.google.com)에서 합니다. 메뉴 이름은 바뀔 수 있습니다.

1. 새 프로젝트를 만들고(예: `swan-beta`), **APIs & Services → Library**에서 **Google Calendar API**를 켭니다.
2. **Google Auth Platform → Branding**
   - 앱 이름 `SWAN`, 사용자 지원 이메일, 개발자 연락처 이메일
   - 앱 홈페이지 `https://<도메인>/about`, 개인정보처리방침 `https://<도메인>/privacy`
   - 승인된 도메인 `<도메인>` (9-1에서 소유 확인한 것)
   - 로고는 넣지 않아도 됩니다. 넣으면 바꿀 때마다 다시 확인받습니다.
3. **Audience**: **External**
4. **Data Access**: `openid`, `.../auth/userinfo.email`, `.../auth/calendar.events.readonly`
5. **Clients → Create client → Web application**. **Authorized redirect URIs**에 글자 그대로 넣습니다.
   - `https://<도메인>/api/auth/google/callback` (로그인)
   - `https://<도메인>/api/calendar/google/callback` (캘린더)
   - 로컬 확인용: `http://localhost:3000/api/auth/google/callback`, `http://localhost:3000/api/calendar/google/callback`
6. 클라이언트 ID·비밀값을 Vercel 환경변수에 넣고 다시 배포합니다. 채팅이나 이슈에 붙여 넣지 마세요.
   - `GOOGLE_REDIRECT_URI` = `https://<도메인>/api/calendar/google/callback`, `SWAN_CONTACT_EMAIL` = 지원 이메일과 같은 값
   - **`GOOGLE_TOKEN_KEY`**도 함께 넣습니다: `openssl rand -base64 32`로 만들고 덤프와 다른 곳에 따로 보관. **바꾸면 저장된 연결을 풀 수 없어 전원이 다시 연결**해야 하니 바꾸지 마세요.
7. **Audience → Publish app**으로 **In production**으로 바꿉니다 (Testing으로 두지 않기).

### 9-3. 심사 신청 (베타 중)
베타 운영과 별개로 진행합니다. 승인되면 자동으로 적용되므로 기다리는 동안 할 일은 없습니다.
1. **Verification Center**에서 **브랜드 확인**을 신청합니다 (자동이면 몇 분, 수동 검토는 영업일 2~3일).
2. 캘린더 시연 영상을 찍습니다 (Google 화면 언어는 **English**로). 아래 대본 참고. YouTube에 "일부 공개"로 올립니다.
   - 팀 계정 하나로 찍습니다 (100명 상한에 셈).
3. **Verification Center → Data access**에서 `calendar.events.readonly`의 사용 이유와 영상 링크를 내고 신청합니다 (공식 영업일 3~5일, 보완 요청이 오면 더 걸림).
4. 승인되면 경고 화면과 인원 상한이 사라집니다. 참가자는 다시 연결할 필요가 없습니다.
   - 심사 중에는 Branding을 바꿀 수 없습니다. 승인 뒤 요청 권한을 바꾸면 다시 심사·동의가 필요합니다.

**권한 사용 이유 (제출용 초안)**
> SWAN is a study planner that schedules exam-preparation tasks into a student's free time. With the student's explicit opt-in,
> SWAN reads the start time, end time and title of events on the student's primary Google Calendar for the exam period, and
> excludes those times when it places study tasks, so that study sessions never overlap classes, appointments or other events.
> Event titles are shown only to the student in their weekly schedule so they can see why a time slot is unavailable, and the
> student can remove an individual event from planning (for example, an event they plan to skip).
> SWAN never creates, modifies or deletes calendar events, and calendar data is not used for advertising, not sold, and not sent to
> any AI model. We request calendar.events.readonly rather than calendar.readonly because SWAN only lists events and never reads
> calendar lists or settings. calendar.freebusy is not sufficient because it returns only busy intervals without event identifiers
> and titles, which the student needs to see and individually remove an event from planning.

**시연 영상 대본**
1. `https://<도메인>/about`에서 앱 이름과 설명을 보여 줌 → 개인정보처리방침 링크
2. Google 로그인 → 동의 화면에서 앱 이름 SWAN과 요청 범위가 보이게 (주소창의 `client_id`가 보이면 더 좋음)
3. S01에서 과목 등록 → "Google 캘린더 연결" → **calendar.events.readonly 동의 화면 전체**가 보이게
4. 캘린더 일정이 주간 일정에 바쁜 시간으로 나타나고, 그 시간을 피해 공부 블록이 놓이는 것을 보여 줌
5. 일정 하나를 계획에서 빼는 동작, 연결 해제(일정 삭제·권한 취소)까지

### 링크를 돌리기 전에 확인
- 개인정보처리방침의 초안 표시·구현 가정 값을 팀이 확정했는지. 브랜드 확인은 신청해 두면 좋지만 필수는 아님
- **In production**인지 (Testing이면 등록한 이메일만 들어오고 7일마다 캘린더가 끊김), `GOOGLE_TOKEN_KEY`를 넣었는지
- 참가자 안내문에 **캘린더 경고 화면 넘어가는 법**을 캡처와 함께 넣었는지: 영어 화면은 **Advanced → Go to SWAN (unsafe)**, 한국어 화면은 **고급 → SWAN(으)로 이동(안전하지 않음)**. 심사 전이라 뜨는 화면이고 SWAN은 캘린더를 읽기만 한다는 설명도 함께
- 카카오톡·에브리타임 같은 **앱 안 브라우저에서는 Google이 로그인을 막습니다.** 로그인 화면이 이를 알아보고 외부 브라우저로 안내하지만, 앱마다 동작이 달라 실제 폰으로 확인해야 합니다: 카카오톡(Android·iPhone), 에브리타임(Android·iPhone).
- 학교 Google 계정은 학교 관리자가 외부 앱을 막았을 수 있습니다. 막히면 개인 Gmail을 쓰도록 안내하세요.
- 점검용 계정을 지우고(`beta delete-user`), Supabase를 Pro로 올리고, Deployment Protection을 Standard로 낮춥니다.
- `SWAN_SIGNUP_LIMIT`을 100보다 넉넉히 낮게(예: `60`) 정하세요(캘린더 100명 상한). 가입 코드가 든 링크는 본 사람 누구나 쓸 수 있습니다.
