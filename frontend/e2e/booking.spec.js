// 예매 한 바퀴: U-03 검색 → U-04 대기열 → U-05 좌석 선점 → U-06 결제 → U-07 결과 → U-08 예매 내역에서 취소.
// 실제 백엔드(Oracle·Redis·Kafka)에 붙어 돈다. 결제는 앱 안의 가짜 PG(jejari.payment.pg.mode=mock)
import { expect, freshPerson, seoulDate, signupAndLogin, test } from './helpers.js';

const TEST_CARD = '4111111111111111'; // 끝자리 1 = 승인 (0 거절 · 9 결과 모름 · 8 늦은 승인)

/** 검색 화면에서 출발·도착·날짜를 고르고 [열차 찾기]. 예매할 수 있는 첫 카드를 돌려준다 */
async function searchBookable(page) {
  await page.goto('/');
  // 역 판(StationPicker): 버튼을 눌러 펼치고 역을 고른다. 반대쪽 역을 고르면 서로 바뀌므로 이름 앞부분으로 찾는다
  await expect(page.getByRole('button', { name: /^출발역 / })).not.toHaveAttribute('aria-label', /역 고르기$/);
  await page.getByRole('button', { name: /^출발역 / }).click();
  await page.getByRole('option', { name: /^서울/ }).click();
  await page.getByRole('button', { name: /^도착역 / }).click();
  await page.getByRole('option', { name: /^부산/ }).click();
  await expect(page.getByRole('button', { name: '출발역 서울' })).toBeVisible();
  await expect(page.getByRole('button', { name: '도착역 부산' })).toBeVisible();
  // 오늘 열차는 이미 떠났을 수 있어 내일·모레 중 예매가 열린 날을 찾는다
  for (const days of [1, 2, 3]) {
    const date = seoulDate(days);
    const [, m, d] = date.split('-').map(Number);
    await page.getByRole('button', { name: /운행일/ }).click();
    const dlg = page.getByRole('dialog');
    let target = dlg.getByRole('button', { name: `${m}월 ${d}일` });
    if (!(await target.isVisible())) await dlg.getByRole('button', { name: '다음 달' }).click();
    await dlg.getByRole('button', { name: `${m}월 ${d}일` }).click();
    await dlg.getByRole('button', { name: '적용' }).click();
    await page.getByRole('button', { name: '열차 찾기' }).click();
    const book = page.getByRole('button', { name: '예매하기' }).first();
    await expect(book.or(page.getByText(/열차가 없어요|조건에 맞는/)).first()).toBeVisible();
    if (await book.isVisible()) return book;
  }
  throw new Error('사흘 안에 예매할 수 있는 서울 → 부산 열차가 없어요 (시드·운행 이어 주기 확인)');
}

test('검색부터 결제·취소까지 한 바퀴', async ({ page }) => {
  test.setTimeout(150_000);
  await signupAndLogin(page, freshPerson());

  // U-03 → U-04: 줄 서기. 사람이 없으면 바로 입장해 좌석 화면으로 넘어간다
  const book = await searchBookable(page);
  await book.click();
  await page.waitForURL(/\/queue\/\d+/);
  await page.waitForURL(/\/runs\/\d+\/seats/, { timeout: 60_000 });

  // U-05: 빈 좌석 하나 고르고 잡기
  const free = page.getByRole('button', { name: /빈 좌석/ }).first();
  await expect(free).toBeVisible();
  await free.click();
  await expect(page.getByRole('button', { name: /빈 좌석|내가 고른 좌석/ }).and(page.locator('[aria-pressed="true"]'))).toHaveCount(1);
  await page.getByRole('button', { name: '이 좌석 잡기' }).click();

  // U-06: 결제
  await page.waitForURL(/\/pay\/\d+$/);
  const reservationId = page.url().match(/\/pay\/(\d+)/)[1];
  await expect(page.getByRole('timer')).toHaveText(/\d{1,2}:\d{2}/);
  await page.getByLabel('가상 카드번호 직접 넣기').fill(TEST_CARD);
  await page.getByRole('button', { name: /결제하기$/ }).click();

  // U-07: 확정 (가짜 PG는 바로 승인. 결과 확인 폴링이 3초 간격이라 넉넉히)
  await page.waitForURL(new RegExp(`/pay/${reservationId}/result`));
  await expect(page.getByRole('heading', { name: '예매가 확정됐어요' })).toBeVisible({ timeout: 30_000 });

  // U-08: 예매 내역에서 그 표를 찾아 취소 (수수료 견적 → 두 번 눌러 확정)
  await page.goto('/reservations');
  const card = page.locator(`#res-${reservationId}`);
  await expect(card.getByText('확정', { exact: true })).toBeVisible();
  await card.getByRole('button', { name: '취소', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: '예매 취소' });
  await expect(sheet.getByText('돌려받는 돈')).toBeVisible();
  await sheet.getByRole('button', { name: '취소하기' }).click();
  await sheet.getByRole('button', { name: '한 번 더 누르면 취소돼요' }).click();
  await expect(sheet.getByText(/취소했어요/)).toBeVisible();
  await sheet.getByRole('button', { name: '확인' }).click();

  // 새로 불러와도 취소로 남아 있다 (화면 상태가 아니라 서버 상태)
  await page.reload();
  await expect(page.locator(`#res-${reservationId}`).getByText('취소', { exact: true })).toBeVisible();
});

/** 검색 → 줄 → 빈 좌석 하나 잡기. 결제 화면의 예약 번호를 돌려준다 */
async function holdOneSeat(page) {
  const book = await searchBookable(page);
  await book.click();
  await page.waitForURL(/\/runs\/\d+\/seats/, { timeout: 60_000 });
  await page.getByRole('button', { name: /빈 좌석/ }).first().click();
  await page.getByRole('button', { name: '이 좌석 잡기' }).click();
  await page.waitForURL(/\/pay\/\d+$/);
  return page.url().match(/\/pay\/(\d+)/)[1];
}

// 가입 한도(IP당 시간당 auth.signup_rate_per_hour)를 아끼려고 아래는 global-setup의 회원을 쓴다
test('결제 화면에서 잡은 좌석 취소', async ({ memberPage: page }) => {
  test.setTimeout(120_000);
  const id = await holdOneSeat(page);
  await page.getByRole('button', { name: '잡은 좌석 취소' }).click();
  await page.getByRole('button', { name: '한 번 더 누르면 좌석을 놓아요' }).click();
  await page.waitForURL(/\/reservations/);
  await expect(page.locator(`#res-${id}`).getByText('취소', { exact: true })).toBeVisible();
  await expect(page.locator(`#res-${id}`).getByText('결제 전에 놓은 좌석이에요')).toBeVisible();
});

// 시험 카드 끝자리 0 = 거절. 서버는 그 예약을 끝내고 좌석을 돌려준다 → 결과 화면에 실패 안내, 내역에는 결제 대기가 남지 않는다
test('결제 거절 → 실패 안내', async ({ memberPage: page }) => {
  test.setTimeout(120_000);
  const id = await holdOneSeat(page);
  await page.getByLabel('가상 카드번호 직접 넣기').fill('4111111111111110');
  await page.getByRole('button', { name: /결제하기$/ }).click();
  await page.waitForURL(new RegExp(`/pay/${id}/result`));
  await expect(page.getByRole('heading', { name: '결제가 승인되지 않았어요' })).toBeVisible({ timeout: 30_000 });
  await page.goto('/reservations');
  await expect(page.locator(`#res-${id}`)).toBeVisible();
  await expect(page.locator(`#res-${id}`).getByText('결제 대기', { exact: true })).toHaveCount(0);
});
