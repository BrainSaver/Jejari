// 시험 전에 한 번: 회원 1명을 화면으로 가입·로그인해 본다(U-02 → U-01). 성공하면 그 회원의 이메일·비밀번호(가짜 값)를 저장해
// 화면 둘러보기 시험이 같은 회원으로 로그인한다. 관리자 계정이 있으면 관리자 로그인 화면(A-00)도 한 번 시험한다.
import { chromium } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { AUTH_DIR, MEMBER_FILE, hasAdmin, signupAndLogin } from './helpers.js';

export default async function globalSetup(config) {
  const { baseURL } = config.projects[0].use;
  mkdirSync(AUTH_DIR, { recursive: true });
  const browser = await chromium.launch();
  try {
    const member = await browser.newContext({ baseURL, locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
    const person = await signupAndLogin(await member.newPage());
    writeFileSync(MEMBER_FILE, JSON.stringify({ email: person.email, password: person.password }));

    if (hasAdmin()) {
      const admin = await browser.newContext({ baseURL, locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
      const page = await admin.newPage();
      await page.goto('/admin/login');
      await page.getByLabel('관리자 ID').fill(process.env.E2E_ADMIN_ID);
      await page.getByLabel('비밀번호').fill(process.env.E2E_ADMIN_PASSWORD);
      await page.getByRole('button', { name: '들어가기' }).click();
      await page.waitForURL(/\/admin\/dashboard/);
    }
  } finally {
    await browser.close();
  }
}
