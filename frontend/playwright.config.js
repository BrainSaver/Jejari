// 화면 E2E (Playwright). 실제 앱(백엔드 + 같은 출처로 나가는 프론트)에 붙어 돈다.
//   준비: docker compose up -d → ./gradlew buildFrontend bootJar
//         → java -jar build/libs/*.jar --jejari.risk.instant-step=false --jejari.payment.risk-block=false
//         (Playwright는 봇처럼 움직여 위험 점수가 올라 결제에서 본인 확인에 걸린다. CI .github/workflows/e2e.yml과 같게)
//   실행: cd frontend && npm run e2e            (주소를 바꾸려면 E2E_BASE_URL=http://localhost:5173)
// 관리자 화면은 .env의 JEJARI_ADMIN_BOOTSTRAP_ID·PASSWORD를 E2E_ADMIN_ID·E2E_ADMIN_PASSWORD로 같이 넘겨야 돈다 (없으면 건너뜀)
import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  // 한 회원이 한 번에 한 줄에만 설 수 있어(QUEUE_DUPLICATED) 회원을 공유하는 시험이 겹치지 않게 한 줄로 돌린다
  workers: 1,
  fullyParallel: false,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  globalSetup: './e2e/global-setup.js',
  use: {
    baseURL: process.env.E2E_BASE_URL || 'http://localhost:8080',
    locale: 'ko-KR',
    timezoneId: 'Asia/Seoul',
    trace: 'off',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 860 } } },
    // 폭 390px (CLAUDE.md: 모바일에서도 동작). 화면 둘러보기만 돈다
    { name: 'mobile', use: { ...devices['Desktop Chrome'], viewport: { width: 390, height: 844 }, isMobile: false, hasTouch: true }, testMatch: /screens\..*\.spec\.js/ },
  ],
});
