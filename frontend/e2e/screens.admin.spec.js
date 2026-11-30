// 관리자 화면 둘러보기 (A-01~A-11). 화면마다: 제목이 보이고, JS 오류·console.error·서버 5xx가 없고, 가로로 넘치지 않는다.
// 관리자 계정은 E2E_ADMIN_ID·E2E_ADMIN_PASSWORD로 받는다 (앱의 JEJARI_ADMIN_BOOTSTRAP_*와 같은 값). 없으면 건너뜀
import { expect, hasAdmin, test } from './helpers.js';
import { noHorizontalScroll, settle } from './screen-checks.js';

test.skip(!hasAdmin(), 'E2E_ADMIN_ID·E2E_ADMIN_PASSWORD가 없어 관리자 화면은 건너뜀');

const SCREENS = [
  ['A-01 실시간 예매 현황', '/admin/dashboard', '실시간 예매 현황'],
  ['A-02 위험 사용자', '/admin/risk', '위험 사용자'],
  ['A-03 의심 케이스', '/admin/cases', '의심 케이스'],
  ['A-04 단체 신청', '/admin/groups', '단체 신청'],
  ['A-05 기준 데이터', '/admin/master', '기준 데이터'],
  ['A-06 운행·명절 행사', '/admin/runs', '운행·명절 행사'],
  ['A-07 운영 설정', '/admin/settings', '운영 설정'],
  ['A-08 배포', '/admin/deploy', '배포'],
  ['A-09 모델 관리', '/admin/models', '모델 관리'],
  ['A-10 트래픽 관제', '/admin/traffic', '트래픽 관제'],
  ['A-11 봇 대회 결과', '/admin/contests', '봇 대회 결과'],
  ['API 문서', '/admin/api-docs', 'API 문서'],
];

test('A-00 로그인 화면', async ({ page }) => {
  await page.goto('/admin/login');
  await expect(page.getByRole('heading', { name: '운영 콘솔' })).toBeVisible();
  await noHorizontalScroll(page);
});

test('로그인 없이 관리자 화면에 오면 로그인으로', async ({ page }) => {
  await page.goto('/admin/dashboard');
  await page.waitForURL(/\/admin\/login/);
});

test('틀린 비밀번호는 안내가 뜬다', async ({ page }) => {
  await page.goto('/admin/login');
  await page.getByLabel('관리자 ID').fill('no-such-admin');
  await page.getByLabel('비밀번호').fill('Wrong-pass-1234');
  await page.getByRole('button', { name: '들어가기' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
});

for (const [name, path, heading] of SCREENS) {
  test(name, async ({ adminPage: page }) => {
    await page.goto(path);
    await expect(page.getByRole('heading', { name: heading, exact: true }).first()).toBeVisible();
    await settle(page);
    await noHorizontalScroll(page);
  });
}

test('케이스·단체 상세가 열린다 (목록에 있으면)', async ({ adminPage: page }) => {
  for (const list of ['/admin/cases', '/admin/groups']) {
    await page.goto(list);
    await settle(page);
    const link = page.locator(`a[href^="${list}/"]`).filter({ visible: true }).first();
    if (!(await link.count())) continue;
    await link.click();
    await page.waitForURL(new RegExp(`${list}/[^/]+$`));
    await settle(page);
    await noHorizontalScroll(page);
    // 케이스 상세 요약 4칸: 폭 390px에 4칸을 억지로 두면 칸이 85px라 글자가 세로로 늘어진다. 좁으면 2칸씩 (admin.css .kpis.k4)
    const cells = await page.locator('.kpis .kpi').evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().width)));
    for (const w of cells) expect(w, `요약 칸이 너무 좁음 (${cells.join(', ')}px)`).toBeGreaterThanOrEqual(140);
  }
});

test('API 문서: 관리자 토큰으로 회원·관리자 문서를 받아 그린다', async ({ adminPage: page }) => {
  await page.goto('/admin/api-docs');
  await expect(page.locator('.swagger-ui .opblock-tag', { hasText: '열차 조회' })).toBeVisible({ timeout: 15000 });
  await page.locator('.swagger-ui select#select').selectOption({ label: '관리자' });
  await expect(page.locator('.swagger-ui .opblock-tag', { hasText: '관리자 · 운행' })).toBeVisible({ timeout: 15000 });
});

test('없는 관리자 주소는 대시보드로', async ({ adminPage: page }) => {
  await page.goto('/admin/no-such');
  await page.waitForURL(/\/admin\/dashboard/);
});
