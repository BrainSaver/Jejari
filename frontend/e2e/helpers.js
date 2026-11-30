// E2E 공용 도구
import { test as base, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

export const AUTH_DIR = new URL('./.auth/', import.meta.url).pathname;
export const MEMBER_FILE = AUTH_DIR + 'member.json'; // global-setup이 가입시킨 회원의 이메일·비밀번호 (가짜 값)
export const hasAdmin = () => !!(process.env.E2E_ADMIN_ID && process.env.E2E_ADMIN_PASSWORD);

/** 서울 날짜 YYYY-MM-DD (+days일) */
export function seoulDate(days = 0) {
  const d = new Date(Date.now() + days * 86400_000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(d);
}

/** 겹치지 않는 시험 회원 정보 (가짜 값만). 휴대폰 끝 0000은 인증 실패용 번호라 피한다 */
export function freshPerson() {
  const n = Date.now() % 1e8;
  const tail = String(n % 10000).padStart(4, '0').replace(/^0000$/, '0001');
  const mid = String(Math.floor(n / 10000) % 10000).padStart(4, '0');
  const syl = '가나다라마바사아자차카타파하';
  return { name: '시험' + syl[n % 14] + syl[Math.floor(n / 14) % 14], phone: `010-${mid}-${tail}`, email: `e2e-${n}-${Math.random().toString(36).slice(2, 6)}@example.com`, password: 'E2e-pass-' + n };
}

/** U-02 회원가입 → U-01 로그인 (화면으로). 끝나면 로그인된 상태로 next 화면에 있다 */
export async function signupAndLogin(page, person = freshPerson(), next = '/') {
  await page.goto('/signup?next=' + encodeURIComponent(next));
  await page.getByLabel('이름').fill(person.name);
  await page.getByLabel('휴대폰 번호').fill(person.phone.replace(/-/g, ''));
  await page.getByRole('button', { name: '인증하기' }).click();
  const email = page.getByLabel('이메일');
  await expect(email.or(page.getByRole('alert'))).toBeVisible();
  if (!(await email.isVisible())) throw new Error('본인인증 실패: ' + (await page.getByRole('alert').innerText()));
  await email.fill(person.email);
  await page.getByLabel('비밀번호', { exact: true }).fill(person.password);
  await page.getByLabel('비밀번호 확인').fill(person.password);
  await page.getByRole('button', { name: '가입하기' }).click();
  await expect(page.getByText('가입했어요')).toBeVisible();
  await expect(page.getByLabel('이메일')).toHaveValue(person.email);
  await page.getByLabel('비밀번호').fill(person.password);
  await page.getByRole('button', { name: '로그인' }).click();
  await page.waitForURL((u) => !u.pathname.startsWith('/login'));
  return person;
}

/**
 * 화면이 조용히 깨진 것을 잡는다: 잡히지 않은 JS 오류, console.error, 서버 5xx.
 * 4xx는 화면이 처리하는 정상 흐름(비로그인 리프레시 401 등)이라 보지 않는다.
 * 시험이 끝날 때 하나라도 있으면 실패로 처리한다.
 */
async function watched(page, use, testInfo) {
  const problems = [];
  page.on('pageerror', (e) => problems.push(`JS 오류: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/status of 4\d\d|favicon/i.test(m.text())) problems.push(`console.error: ${m.text()}`);
  });
  page.on('response', (r) => {
    if (r.status() >= 500) problems.push(`서버 ${r.status()}: ${r.request().method()} ${new URL(r.url()).pathname}`);
  });
  await use(page);
  if (testInfo.status === testInfo.expectedStatus) expect(problems, '화면에서 오류가 났어요').toEqual([]);
  else if (problems.length) testInfo.annotations.push({ type: '화면 오류', description: problems.join('\n') });
}

/**
 * 로그인한 브라우저 문맥을 워커마다 하나 만들어 같이 쓴다 (시험마다 그 안에 새 탭).
 * 리프레시 토큰은 쓸 때마다 새로 바뀌고 옛 토큰을 다시 쓰면 세션 전체가 끊긴다(재사용 탐지). 그래서 storageState 파일을
 * 시험마다 불러오면 두 번째 시험부터 로그아웃된다. 한 문맥 안에서 탭만 새로 열면 바뀐 쿠키가 이어진다.
 * 로그인은 화면이 아니라 API로 한 번 (IP당 분당 로그인 한도 auth.login_rate_per_min을 아끼려고. 화면 로그인은 global-setup이 시험).
 */
async function loggedInContext(browser, workerInfo, path, body) {
  const { baseURL, viewport, hasTouch, locale, timezoneId } = workerInfo.project.use;
  const context = await browser.newContext({ baseURL, viewport, hasTouch, locale, timezoneId });
  const r = await context.request.post(path, { data: body });
  if (!r.ok()) throw new Error(`로그인 실패 ${path}: ${r.status()} ${await r.text()}`);
  return context;
}

export const test = base.extend({
  page: async ({ page }, use, testInfo) => watched(page, use, testInfo),
  memberContext: [
    async ({ browser }, use, workerInfo) => {
      const { email, password } = JSON.parse(readFileSync(MEMBER_FILE, 'utf8'));
      const ctx = await loggedInContext(browser, workerInfo, '/api/v1/auth/login', { email, password, remember: false });
      await use(ctx);
      await ctx.close();
    },
    { scope: 'worker' },
  ],
  adminContext: [
    async ({ browser }, use, workerInfo) => {
      const body = { loginId: process.env.E2E_ADMIN_ID, password: process.env.E2E_ADMIN_PASSWORD };
      const ctx = await loggedInContext(browser, workerInfo, '/api/v1/admin/auth/login', body);
      await use(ctx);
      await ctx.close();
    },
    { scope: 'worker' },
  ],
  /** 로그인한 회원 탭 */
  memberPage: async ({ memberContext }, use, testInfo) => {
    const page = await memberContext.newPage();
    await watched(page, use, testInfo);
    await page.close();
  },
  /** 로그인한 관리자 탭 (E2E_ADMIN_ID가 없으면 관리자 시험은 건너뜀) */
  adminPage: async ({ adminContext }, use, testInfo) => {
    const page = await adminContext.newPage();
    await watched(page, use, testInfo);
    await page.close();
  },
});
export { expect };
