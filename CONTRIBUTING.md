# 협업 규칙 (Git / GitHub)

## 브랜치 전략 — GitHub Flow
- `main`: 항상 빌드·테스트가 통과하는 상태. **직접 push 금지**(브랜치 보호 규칙으로 막아둡니다).
- 작업 브랜치: `<타입>/<F번호>-<짧은설명>`
  - 예: `feat/F07-progress-input`, `fix/F06-timer-pause`, `chore/ci-cache`, `docs/readme`
- 하나의 브랜치 = 하나의 이슈 = 하나의 PR. 작게, 자주 머지합니다.

## 하루 작업 흐름
```bash
git switch main && git pull            # 1. 최신 main 받기
git switch -c feat/F07-progress-input  # 2. 브랜치 만들기
# ... 작업 ...
pnpm check                             # 3. 타입체크 + 테스트
git add -A && git commit -m "feat(web): F07 수행률 입력 UI"
git push -u origin HEAD                # 4. push
gh pr create --fill                    # 5. PR 생성 (또는 GitHub 웹에서)
```
머지 전에 main이 바뀌었으면 `git pull --rebase origin main` 후 다시 `pnpm check`.

## 커밋 메시지 (Conventional Commits)
`<type>(<scope>): <내용>` — type: `feat` `fix` `refactor` `test` `docs` `chore` / scope: `web` `contracts` `agent` `scheduler` `db` `ci`

## PR 규칙
- 리뷰어 최소 1명 승인 + CI 통과 후 **Squash and merge**.
- `packages/contracts`(회의에서 확정한 공통 스키마)를 바꾸는 PR은 제목에 `[contract]`. 필드 추가는 팀에 공유 후 진행, 기존 필드의 의미·필수성 변경은 4개 파트 합의.
- AI 에이전트가 만든 PR도 사람이 diff를 읽고 승인합니다. 에이전트가 만든 코드라고 리뷰를 생략하지 않습니다.

## GitHub 저장소 설정 (팀장 1회)
1. Settings → Branches → Add rule → `main`
   - Require a pull request before merging (Required approvals: 1)
   - Require status checks to pass → `check` 선택 (첫 PR에서 CI가 한 번 돈 뒤 목록에 나타남)
2. Settings → General → Pull Requests → **Allow squash merging**만 켜고, *Automatically delete head branches* 켜기
3. Settings → Collaborators → 팀원 초대 (Write 권한)
4. `.github/CODEOWNERS`에 팀원 아이디 채우기
5. Issues에 F01~F12 이슈 생성, Projects(보드)로 진행 관리
