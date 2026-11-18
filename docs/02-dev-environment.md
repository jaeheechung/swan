# 개발 환경 구축 (macOS 기준)

팀원 모두 같은 순서로 한 번씩 진행합니다. 약 20~30분.

> **빠른 방법:** 아래 1~4단계를 자동으로 해주는 스크립트가 있습니다. 클론한 폴더에서 `bash scripts/setup-mac.sh`
> (여러 번 실행해도 안전하며, 이미 된 단계는 건너뜁니다.)

## 1. 기본 도구 설치
```bash
# Homebrew (없으면)
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"

# git, GitHub CLI, Node 버전 관리자
brew install git gh fnm

# Node 22 (저장소의 .nvmrc 기준)
echo 'eval "$(fnm env --use-on-cd)"' >> ~/.zshrc && source ~/.zshrc
fnm install 22 && fnm default 22

# pnpm (Node에 포함된 corepack으로)
corepack enable
pnpm -v      # 버전이 나오면 OK
```
에디터는 VS Code 또는 Cursor를 권장합니다.

**Docker Desktop**도 설치합니다 (로컬 DB용). https://www.docker.com/products/docker-desktop/ 에서 받아 설치하고 한 번 실행해 두세요.
```bash
docker --version          # 버전이 나오면 OK
```

## 2. Git·GitHub 최초 설정
```bash
git config --global user.name  "본인 이름"
git config --global user.email "GitHub에 등록된 이메일"
git config --global init.defaultBranch main
git config --global pull.rebase true

gh auth login     # GitHub.com → HTTPS → 브라우저 로그인
```

## 3. 저장소 만들기 (팀장 1회)
이 `swan/` 폴더가 저장소 루트입니다.
```bash
cd ~/Desktop/POSTECH/UGRP/SWAN/swan
mv _github .github           # CI·PR 템플릿 폴더 이름 복원 (처음 1회)
git init
pnpm install                 # pnpm-lock.yaml 생성
pnpm check                   # 타입체크 + 테스트 통과 확인
git add -A
git commit -m "chore: initial scaffold"
gh repo create swan --private --source=. --push
```
그 다음 `CONTRIBUTING.md`의 "GitHub 저장소 설정"(브랜치 보호, 팀원 초대)을 진행합니다.
팀 GitHub Organization이 있으면 `gh repo create <org>/swan --private ...`로 만드세요.

## 4. 팀원: 클론하고 실행
```bash
gh repo clone <owner>/swan
cd swan
pnpm install
cp .env.example .env    # 저장소 루트에 하나만. 로컬 DB 값은 그대로 쓰면 됨
pnpm db:up              # 로컬 Postgres 17 실행 (Docker)
pnpm db:migrate         # 마이그레이션 적용
pnpm db:seed            # 예시 데이터 (금융공학·선형대수)
pnpm dev                # http://localhost:3000
```
`http://localhost:3000/api/health`에서 `{"ok":true,...}`가 나오면 패키지 연결까지 정상입니다.
`http://localhost:3000/schedule`에서 "재계획"을 누르면 시드 데이터로 스케줄이 만들어집니다.

## 5. 자주 쓰는 명령
| 명령 | 하는 일 |
| --- | --- |
| `pnpm dev` | 웹 개발 서버 (기본 3000 포트, 다른 포트: `pnpm dev -- -p 3001`) |
| `pnpm check` | 전 패키지 타입체크 + 테스트 (PR 전 필수) |
| `pnpm test` | 테스트만 |
| `pnpm build` | 배포용 빌드 |
| `pnpm --filter @swan/scheduler test -- --watch` | 특정 패키지 테스트 감시 모드 |
| `pnpm --filter @swan/web add <패키지>` | 웹 앱에 의존성 추가 |

## 6. 로컬 DB (Docker + Postgres + Prisma)
DB는 `docker-compose.yml`의 Postgres 17 컨테이너(`swan-db`)입니다. **호스트 포트는 5433**입니다 (이미 설치된 Postgres의 5432와 겹치지 않도록).
처음 실행할 때 개발용 DB `swan`과 테스트용 DB `swan_test`가 함께 만들어집니다.

| 명령 | 하는 일 |
| --- | --- |
| `pnpm db:up` | DB 컨테이너 실행 (준비될 때까지 기다림) |
| `pnpm db:down` | DB 컨테이너 중지 (데이터는 볼륨에 남음) |
| `pnpm db:migrate` | 스키마 변경을 마이그레이션 파일로 만들고 개발 DB에 적용 (`prisma migrate dev`) |
| `pnpm db:migrate:deploy` | 이미 있는 마이그레이션만 적용 (서버 DB용, `prisma migrate deploy`) |
| `pnpm db:seed` | 데모 사용자 데이터를 지우고 예시 데이터를 넣음 |
| `pnpm db:reset` | 개발 DB를 비우고 마이그레이션 + 시드를 다시 적용 (**데이터 전부 삭제**) |
| `pnpm db:generate` | Prisma Client 다시 생성 (`pnpm install` 때 자동으로 실행됨) |

- **환경변수** (루트 `.env`): `DATABASE_URL`(앱 실행), `DIRECT_URL`(마이그레이션), `TEST_DATABASE_URL`(테스트). 로컬에서는 앞의 둘이 같은 값입니다.
- **스키마 바꾸기**: `packages/db/prisma/schema.prisma` 수정 → `pnpm db:migrate` (이름 입력) → 생성된 `packages/db/prisma/migrations/*`를 함께 커밋.
  공통 스키마(Data 2·3·4·7)에 해당하는 열은 `packages/contracts`와 짝이 맞아야 하며, `pnpm test`의 일치 검사 테스트가 확인합니다.
- **테스트 DB**: `pnpm test`가 `swan_test`에 마이그레이션을 적용하고 데이터를 지우며 테스트합니다. `TEST_DATABASE_URL`을 비우면 DB 테스트만 건너뜁니다.
- **DB 직접 보기**: `docker exec -it swan-db psql -U swan -d swan` 또는 `pnpm --filter @swan/db exec prisma studio`
- **완전히 처음부터**: `docker compose down -v` (볼륨까지 삭제) → `pnpm db:up` → `pnpm db:migrate` → `pnpm db:seed`

자주 막히는 곳
- `pnpm db:up`이 이미지 내려받기에서 멈춤 → Docker Desktop을 재시작한 뒤 다시 실행.
- `port is already allocated` → 다른 컨테이너가 5433을 쓰는 중. `docker ps`로 확인.
- `DATABASE_URL이 설정되지 않았습니다` → 루트 `.env`가 없는 경우. `cp .env.example .env`.

## 7. (선택) AI 코딩 에이전트
Claude Code 같은 CLI 에이전트를 쓰는 경우 설치 후 터미널에서 한 번 로그인해 둡니다.
```bash
# Claude Code
npm i -g @anthropic-ai/claude-code
claude          # 처음 실행 시 로그인

# (선택) Codex
npm i -g @openai/codex
codex
```
에이전트는 저장소 루트의 `AGENTS.md`(Claude Code는 `CLAUDE.md` → `AGENTS.md`)를 읽고 팀 규칙을 따릅니다.

## 8. API 키 관리
- 루트 `.env`는 gitignore 되어 있어 커밋되지 않습니다. 실수로 커밋했다면 **즉시 키를 폐기·재발급**하세요 (히스토리에서 지워도 이미 유출된 것으로 봅니다).
- 배포 시 키는 Vercel 프로젝트 환경변수에 넣습니다.
