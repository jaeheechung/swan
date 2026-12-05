/**
 * 핵심 흐름 한 줄기 (#282): 로그인(테스트 세션) → 과목 추가 → 시간표 → 실라버스(규칙 기반 mock) → 계획 → 타이머 → 수행률
 * 화면 흐름 버그(#272처럼 단위 테스트로 못 잡는 것)를 잡는 게 목적이라 사용자가 누르는 그대로 따라감.
 * 타이머 종료 ≠ 완료, 수행률 40% → 잔여 100% → 60% (applyProgress, §9)
 */
import { expect, test } from "./fixtures";

const COURSE = "E2E 금융공학";

test("과목 추가부터 수행률 기록까지", async ({ page }) => {
  // 로그인: fixtures.ts가 만든 세션 쿠키로 들어감 (로그인 화면으로 돌려보내지지 않아야 함)
  await page.goto("/plan/new");
  await expect(page).toHaveURL(/\/plan\/new$/);
  await expect(page.getByRole("heading", { name: "어떤 시험을 준비하나요?" })).toBeVisible();

  // 1-1 과목 추가 (시험일은 기본값 = 오늘부터 14일 뒤)
  await page.getByPlaceholder("과목 추가 (예: 금융공학)").fill(COURSE);
  await page.getByRole("button", { name: "추가", exact: true }).click();
  await expect(page.getByText(`과목 "${COURSE}"을 등록했어요`)).toBeVisible();
  await expect(page.locator(".course-list strong", { hasText: COURSE })).toBeVisible();

  // 1-2 한 주 시간표: 기본(매일 19~22시)에 토요일 오전 한 칸을 더 칠함
  const cell = page.getByRole("button", { name: "토요일 09:00", exact: true });
  await expect(cell).toHaveAttribute("aria-pressed", "false");
  await cell.click();
  await expect(cell).toHaveAttribute("aria-pressed", "true");
  const saved = page.waitForResponse((r) => r.url().endsWith("/api/availability") && r.request().method() === "PUT");
  await page.getByRole("button", { name: "다음 · 학습 범위" }).click();
  expect((await saved).ok()).toBe(true);

  // 2 실라버스: TXT 파일을 올리고 해석 (서비스 AI 대신 규칙 기반 mock — 고정 예시 단원을 돌려줌)
  await expect(page.getByText("① 강의계획서 파일을 올려 주세요")).toBeVisible();
  await page.locator('.syllabus input[type="file"]').setInputFiles({
    name: "syllabus.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("금융공학 강의계획서\n1주차 파생상품 개요\n2주차 바이노미얼 모델\n3주차 블랙-숄즈 모형\n4주차 VaR"),
  });
  await expect(page.locator(".file-list")).toContainText("syllabus.txt");
  await page.getByPlaceholder("예: 기말고사, 3~7주차").fill("기말고사, 1~4주차");
  await page.getByRole("button", { name: "해석하기" }).click();
  await expect(page.getByText("강의계획서를 읽어서 학습 범위에 연결했어요")).toBeVisible();
  await expect(page.locator(".result .chapter").first()).toBeVisible();

  // 3 계획 만들기
  await page.getByRole("button", { name: "다음 · 계획 확인" }).click();
  await page.getByRole("button", { name: "계획 만들기", exact: true }).click();
  await expect(page.getByText(`${COURSE} 계획을 만들었어요`)).toBeVisible();
  await expect(page.getByRole("heading", { name: /돌 \d+개를 준비했어요/ })).toBeVisible();
  await page.getByRole("link", { name: "이 계획으로 시작" }).click();
  await expect(page).toHaveURL(/\/$/);

  // 과업 하나를 열어 수행 화면으로 (지금 시각과 상관없이 과업 목록에서 첫 과업)
  await page.goto("/tasks");
  const first = page.locator(".task-item .task-title").first();
  await expect(first).toBeVisible();
  await first.click();
  await expect(page).toHaveURL(/\/run\/task_/);
  await expect(page.locator(".run-head")).toContainText(COURSE);

  // 타이머: 시작 → 끝내기. 끝내도 완료가 아님 (수행률을 따로 적음)
  await page.getByRole("button", { name: "▶ 시작" }).click();
  await expect(page.locator(".ring-label").first()).toHaveText("공부 중");
  await page.getByRole("button", { name: "■ 끝내기" }).click();
  await expect(page.locator(".ring-label").first()).toHaveText("세션 끝냄");
  await expect(page.locator(".badge.done")).toHaveCount(0);

  // 수행률 40% → 남은 분량 100% → 60% 미리보기, 기록
  await page.getByLabel("이번 수행률", { exact: true }).fill("40");
  await expect(page.locator(".remain .after")).toHaveText("60%");
  await page.locator(".run-progress .underline-input").fill("E2E 메모");
  await page.getByRole("button", { name: "기록하고 계획 다시 맞추기" }).click();

  // 기록 뒤 다음 화면 안내가 뜸 → 여기 머물러 결과 확인
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("잔여 100% → 60%");
  await dialog.getByRole("button", { name: "여기 머물기" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".log-row")).toHaveCount(1);
  await expect(page.locator(".log-row").first()).toContainText("40%");
  await expect(page.locator(".log-row").first()).toContainText("100% → 60%");
  await expect(page.locator(".run-memo")).toContainText("E2E 메모");
});
