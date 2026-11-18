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
cp .env.example apps/web/.env.local     # 키는 팀 비밀 채널에서 받아 채우기
pnpm dev                                # http://localhost:3000
```
`http://localhost:3000/api/health`에서 `{"ok":true,...}`가 나오면 패키지 연결까지 정상입니다.

## 5. 자주 쓰는 명령
| 명령 | 하는 일 |
| --- | --- |
| `pnpm dev` | 웹 개발 서버 (기본 3000 포트, 다른 포트: `pnpm dev -- -p 3001`) |
| `pnpm check` | 전 패키지 타입체크 + 테스트 (PR 전 필수) |
| `pnpm test` | 테스트만 |
| `pnpm build` | 배포용 빌드 |
| `pnpm --filter @swan/scheduler test -- --watch` | 특정 패키지 테스트 감시 모드 |
| `pnpm --filter @swan/web add <패키지>` | 웹 앱에 의존성 추가 |

## 6. (선택) AI 코딩 에이전트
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

## 7. API 키 관리
- `.env.local`은 gitignore 되어 있어 커밋되지 않습니다. 실수로 커밋했다면 **즉시 키를 폐기·재발급**하세요 (히스토리에서 지워도 이미 유출된 것으로 봅니다).
- 배포 시 키는 Vercel 프로젝트 환경변수에 넣습니다.
