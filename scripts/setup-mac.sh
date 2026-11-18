#!/usr/bin/env bash
# SWAN 개발 환경 원클릭 설정 (macOS). 여러 번 실행해도 안전합니다 — 이미 된 단계는 건너뜁니다.
# 실행:  bash ~/Desktop/POSTECH/UGRP/SWAN/swan/scripts/setup-mac.sh
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
step() { printf "\n\033[1;34m▶ %s\033[0m\n" "$1"; }
ok()   { printf "  \033[32m✓\033[0m %s\n" "$1"; }
warn() { printf "  \033[33m!\033[0m %s\n" "$1"; }

[[ "$(uname)" == "Darwin" ]] || { echo "macOS에서 실행하세요."; exit 1; }

step "1/9 Xcode Command Line Tools"
if xcode-select -p >/dev/null 2>&1; then ok "설치됨"; else
  xcode-select --install || true
  warn "설치 창이 뜹니다. 설치가 끝나면 이 스크립트를 다시 실행하세요."; exit 0
fi

step "2/9 Homebrew"
if ! command -v brew >/dev/null 2>&1 && [[ ! -x /opt/homebrew/bin/brew && ! -x /usr/local/bin/brew ]]; then
  warn "맥 로그인 비밀번호를 물어보면 입력하세요 (입력해도 화면에 안 보이는 게 정상)."
  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
fi
if [[ -x /opt/homebrew/bin/brew ]]; then BREW=/opt/homebrew/bin/brew; elif [[ -x /usr/local/bin/brew ]]; then BREW=/usr/local/bin/brew; else BREW="$(command -v brew)"; fi
eval "$("$BREW" shellenv)"
grep -q 'brew shellenv' ~/.zprofile 2>/dev/null || echo "eval \"\$($BREW shellenv)\"" >> ~/.zprofile
ok "$(brew --version | head -1)"

step "3/9 git · gh · fnm"
for p in git gh fnm; do brew list "$p" >/dev/null 2>&1 || brew install "$p"; done
ok "$(git --version), gh $(gh --version | head -1 | awk '{print $3}'), fnm $(fnm --version | awk '{print $2}')"

step "4/9 Node 22"
grep -q 'fnm env' ~/.zshrc 2>/dev/null || echo 'eval "$(fnm env --use-on-cd)"' >> ~/.zshrc
eval "$(fnm env)"
fnm install 22 >/dev/null
fnm default 22
fnm use 22 >/dev/null
ok "node $(node -v)"

step "5/9 pnpm"
corepack enable
cd "$REPO_DIR"
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
ok "pnpm $(pnpm -v)"

step "6/9 Git 전역 설정"
if [[ -z "$(git config --global user.name || true)" ]]; then read -rp "  Git에 표시할 이름: " n; git config --global user.name "$n"; fi
if [[ -z "$(git config --global user.email || true)" ]]; then read -rp "  GitHub에 등록된 이메일: " e; git config --global user.email "$e"; fi
git config --global init.defaultBranch main
git config --global pull.rebase true
ok "$(git config --global user.name) <$(git config --global user.email)>"

step "7/9 GitHub 로그인"
if gh auth status >/dev/null 2>&1; then ok "로그인됨"; else
  warn "브라우저가 열리면 화면의 코드를 입력해 로그인하세요."
  gh auth login --hostname github.com --git-protocol https --web
fi

step "8/9 프로젝트 설치·검증"
if [[ -d _github && ! -d .github ]]; then mv _github .github; ok "_github → .github"; fi
[[ -f apps/web/.env.local ]] || { cp .env.example apps/web/.env.local; ok "apps/web/.env.local 생성 (API 키는 나중에 채우기)"; }
pnpm install
pnpm check
ok "타입체크 + 테스트 통과"

step "9/9 Git 저장소 · GitHub 업로드"
if [[ ! -d .git ]]; then
  git init -q && git add -A && git commit -qm "chore: initial scaffold"
  ok "로컬 저장소 생성 + 첫 커밋"
else ok "이미 git 저장소"; fi
if git remote get-url origin >/dev/null 2>&1; then ok "원격: $(git remote get-url origin)"; else
  read -rp "  GitHub에 비공개 저장소 'swan'을 만들고 올릴까요? [y/N] " a
  if [[ "${a:-n}" =~ ^[Yy] ]]; then
    read -rp "  팀 Organization 이름 (개인 계정이면 그냥 Enter): " org
    gh repo create "${org:+$org/}swan" --private --source=. --push
    ok "업로드 완료: $(git remote get-url origin)"
  else warn "건너뜀. 나중에: gh repo create swan --private --source=. --push"; fi
fi

printf "\n\033[1;32m완료!\033[0m  새 터미널 창을 열고:  cd \"%s\" && pnpm dev   →  http://localhost:3000\n" "$REPO_DIR"
command -v claude >/dev/null 2>&1 || warn "Claude Code CLI가 없습니다 (Orca에서 쓰려면): npm i -g @anthropic-ai/claude-code"
