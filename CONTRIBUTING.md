# 협업 규칙 (Git / GitHub)

## 브랜치 전략 — GitHub Flow
- `main`: 항상 빌드·테스트가 통과하는 상태. **직접 push 금지**(브랜치 보호 규칙으로 막아둡니다).
- 작업 브랜치를 만들어 작업합니다. 이슈/작업 내용을 알아볼 수 있는 이름이면 충분합니다(예: `dev`, `feat/progress-input` 등 자유롭게).
- 하나의 브랜치 = 하나의 이슈 = 하나의 PR. 작게, 자주 머지합니다.
- **모든 작업 브랜치는 `main`에서 분기하고 `main`으로 PR을 올립니다.** `dev` 등 영구적인 중간 통합 브랜치는 두지 않습니다 — 이름이 `dev`든 `feat/...`든 역할은 똑같은 작업 브랜치입니다.

## 하루 작업 흐름
```bash
git switch main && git pull            # 1. 최신 main 받기
git switch -c <아무-이름>              # 2. 브랜치 만들기 (예: feat/progress-input)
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
- `packages/contracts`(회의에서 확정한 공통 스키마)를 바꾸는 PR은 제목에 `[contract]`. 사전 공유 없이 바로 PR을 올려도 되지만, 머지 전 반드시 사람이 리뷰하여 변경 사유·영향 범위를 확인합니다. 기존 필드의 의미·필수성 변경은 4개 파트 합의가 있어야 승인합니다.
- AI 에이전트가 만든 PR도 사람이 diff를 읽고 승인합니다. 에이전트가 만든 코드라고 리뷰를 생략하지 않습니다.

## GitHub 저장소 설정 (팀장 1회)
1. Settings → Branches → Add rule → `main`
   - Require a pull request before merging (Required approvals: 1)
   - Require status checks to pass → `check` 선택 (첫 PR에서 CI가 한 번 돈 뒤 목록에 나타남)
2. Settings → General → Pull Requests → **Allow squash merging**만 켜고, *Automatically delete head branches* 켜기
3. Settings → Collaborators → 팀원 초대 (Write 권한)
4. `.github/CODEOWNERS`에 팀원 아이디 채우기
5. 라벨·마일스톤·프로젝트 보드 만들기 (아래 "이슈 관리" 참고)

## 이슈 관리
할 일·결정·버그·피드백은 모두 GitHub Issues에 남기고, **SWAN 개발 보드**(GitHub Projects)에서 진행 상태를 봅니다. 빈 이슈는 막혀 있으니 아래 템플릿 중 하나를 고릅니다.

### 이슈 종류 4가지
| 종류 | 제목 | 언제 | 닫는 시점 |
| --- | --- | --- | --- |
| 기능 (`feature`) | `[F06] 타이머 정지 시간 제외 계산` | F번호 기능을 구현하거나 가짜 구현을 실제로 바꿀 때 | 연결된 PR이 머지되면 자동으로 |
| 버그 (`bug`) | `[버그] 0% 응답 후 블록이 완료로 표시됨` | 동작이 명세와 다를 때. 기대 동작에 명세 § 근거 필수 | 고친 PR이 머지되면 자동으로 |
| 결정 (`decision`) | `[결정] 블록 사이 휴식 길이` | §11 미정 사항, 코드의 `구현 가정`, 도구·서비스 선택처럼 팀이 정해야 할 때 | **결론 칸을 채운 뒤** 직접 닫기 |
| 피드백 (`feedback`) | `[피드백] S04에서 수행률 입력 위치를 못 찾음` | 사용자 테스트 참가자 의견 한 건 | 후속 이슈를 만들었거나 반영하지 않기로 했을 때 |

설정·문서·CI처럼 위에 딱 맞지 않는 작업은 기능 템플릿으로 만들고 `feature` 대신 `chore` 라벨을 붙입니다.

### 라벨 규칙
이슈마다 **종류 1개 + 파트 1개 이상 + 우선순위 1개**를 붙입니다. (결정·피드백 이슈는 우선순위만 붙여도 됩니다.)

| 묶음 | 라벨 |
| --- | --- |
| 종류 | `feature` `bug` `decision` `feedback` `chore` |
| 파트 | `part:frontend` 화면 · `part:backend` API·DB · `part:agent` 서비스 LLM · `part:scheduler` 스케줄러 · `part:contract` 공통 스키마(전원 합의) |
| 우선순위 | `P0` 12월 사용자 테스트 전 필수 · `P1` 있으면 좋음 · `P2` 나중에 |

마일스톤은 Phase 단위(`Phase 1 — 가짜 데이터로 한 바퀴` / `Phase 2 — 실제 LLM·DB` / `Phase 3 — 캘린더·추가 요청` / `12월 사용자 테스트`)로 하나만 고릅니다.

### 이슈 하나 = PR 하나
- 이슈는 **PR 하나로 끝나는 크기**(대략 하루~사흘)로 쪼갭니다. 예: F06 → 타이머 이벤트 기록 / 정지 시간 제외 계산 / 원형 타이머 UI.
- 보드의 `크기` 필드: `S` 반나절 이하 · `M` 하루~이틀 · `L` 사흘 이상(→ 쪼갤 수 있는지 먼저 봅니다).
- 작업을 시작하면 이슈에 자기를 담당자(Assignee)로 지정하고 보드에서 `In Progress`로 옮깁니다.
- PR 본문에 `closes #번호`를 적습니다. 머지되면 이슈가 자동으로 닫히고 보드에서 `Done`으로 갑니다.
- 작업 중 팀 결정이 필요한 게 나오면 혼자 정하지 말고 `[결정]` 이슈를 만들고, 일단 임시값으로 진행하며 코드에 `// 구현 가정:` 주석을 남깁니다.

### 보드 열 (Status)
`Backlog`(언젠가) → `Todo`(이번 주에 할 것) → `In Progress` → `In Review`(PR 올림) → `Done`.
사용자 테스트 기간에는 당장 고쳐야 하는 버그를 `Hotfix` 열에 둡니다.

### 주 1회 정리 루틴 (팀 회의 때 15분)
1. **새 이슈 분류** — 라벨·마일스톤·우선순위가 빠진 이슈를 채웁니다.
2. **이번 주 할 일** — `Backlog`에서 이번 주에 할 것을 `Todo`로 옮기고 담당자를 정합니다.
3. **멈춘 일** — `In Progress`·`In Review`에 일주일 넘게 있는 이슈의 막힌 이유를 확인합니다.
4. **결정 이슈** — 마감이 가까운 `decision` 이슈를 회의 안건으로 올리고, 결론이 난 것은 결론 칸을 채워 닫습니다.
5. **피드백** (테스트 기간) — 새 `feedback` 이슈를 묶고, 고칠 것은 feature/bug 이슈로 만듭니다.
