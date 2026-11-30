import { expect } from '@playwright/test';

/** 화면이 첫 요청을 마칠 때까지 잠깐 기다린다 (폴링 화면이 있어 networkidle은 오지 않을 수 있음) */
export async function settle(page) {
  await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});
}

/** 가로 스크롤이 생기지 않는다 (폭 390px에서 특히). 넘치면 범인 요소를 같이 알려 준다 */
export async function noHorizontalScroll(page) {
  const r = await page.evaluate(() => {
    const w = document.documentElement.clientWidth;
    const over = document.documentElement.scrollWidth - w;
    if (over <= 1) return null;
    const wide = [...document.querySelectorAll('body *')]
      .filter((el) => el.getBoundingClientRect().right > w + 1 && getComputedStyle(el).position !== 'fixed')
      .slice(0, 3)
      .map((el) => `${el.tagName.toLowerCase()}.${[...el.classList].join('.')} (right ${Math.round(el.getBoundingClientRect().right)})`);
    return { over, wide };
  });
  expect(r, `가로로 넘침 (폭 ${page.viewportSize().width}px)`).toBeNull();
}
