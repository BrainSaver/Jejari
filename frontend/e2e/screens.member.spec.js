// 회원 화면 둘러보기 (U-01~U-11). 화면마다: 제목이 보이고, JS 오류·console.error·서버 5xx가 없고, 가로로 넘치지 않는다.
// 데스크톱과 폭 390px 두 번 돈다 (playwright.config.js projects). 로그인 상태는 global-setup이 만든 회원.
import { expect, test } from './helpers.js';
import { noHorizontalScroll, settle } from './screen-checks.js';

const PUBLIC = [
  ['U-01 로그인', '/login', { role: 'button', name: '로그인' }],
  ['U-02 회원가입', '/signup', { role: 'heading', name: '본인인증부터 할게요' }],
  ['U-03 검색 (비회원)', '/', { role: 'heading', name: '어디로 가세요?' }],
  ['비회원 예매', '/guest', { role: 'heading', name: '비회원으로 예매' }],
  ['비회원 예약 조회', '/guest/lookup', { role: 'heading', name: '비회원 예약 조회' }],
  ['없는 주소', '/no-such-page', { role: 'heading', name: '없는 페이지예요' }],
];

const MEMBER = [
  ['U-03 검색', '/', { role: 'heading', name: '어디로 가세요?' }],
  ['U-08 예매 내역', '/reservations', { role: 'tablist' }],
  ['U-09 취소표 대기', '/waitlist', { role: 'heading', name: /취소표/ }],
  ['U-10 알림', '/notifications', { role: 'heading', name: /알림/ }],
  ['U-11 내 정보', '/me', { role: 'heading', name: '내 정보' }],
  ['단체 예매', '/groups', { role: 'heading', name: '단체 예매' }],
  // 없는 예약 번호: 오류 안내가 떠야지 화면이 깨지면 안 된다
  ['U-06 결제 (없는 예약)', '/pay/999999999', { role: 'alert' }],
  ['U-07 결제 결과 (없는 예약)', '/pay/999999999/result', { role: 'alert' }],
];

async function check(page, path, target) {
  await page.goto(path);
  await expect(page.getByRole(target.role, target.name ? { name: target.name } : {}).first()).toBeVisible();
  await settle(page);
  await noHorizontalScroll(page);
}

test.describe('비로그인', () => {
  for (const [name, path, target] of PUBLIC) {
    test(name, async ({ page }) => check(page, path, target));
  }

  test('로그인이 필요한 화면은 로그인으로 보낸다', async ({ page }) => {
    for (const path of ['/reservations', '/me', '/queue/1']) {
      await page.goto(path);
      await page.waitForURL(/\/login\?next=/);
    }
  });
});

test.describe('회원', () => {
  for (const [name, path, target] of MEMBER) {
    test(name, async ({ memberPage }) => check(memberPage, path, target));
  }

  test('검색 → 결과 카드가 뜬다', async ({ memberPage: page }) => {
    await page.goto('/');
    // 역 목록을 받으면 출발역 버튼에 역 이름이 들어간다 (받기 전에는 '출발역 고르기')
    await expect(page.getByRole('button', { name: /^출발역 / })).not.toHaveAttribute('aria-label', /역 고르기$/);
    await page.getByRole('button', { name: '열차 찾기' }).click();
    await expect(page.locator('main.body')).not.toBeEmpty();
    await settle(page);
    await noHorizontalScroll(page);
  });

  test('검색 조건 창 4개가 열리고 닫힌다', async ({ memberPage: page }) => {
    await page.goto('/');
    for (const label of [/운행일/, /출발 시각/, /인원/, /좌석 종류/]) {
      await page.getByRole('button', { name: label }).click();
      const dlg = page.getByRole('dialog');
      await expect(dlg).toBeVisible();
      await noHorizontalScroll(page);
      await dlg.getByRole('button', { name: '닫기' }).click();
      await expect(dlg).toBeHidden();
    }
  });
});
