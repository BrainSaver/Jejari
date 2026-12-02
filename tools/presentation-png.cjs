#!/usr/bin/env node
// docs/발표/도식.html의 그림을 PNG로 내보낸다. Playwright(크로미움)가 있어야 한다.
//   node tools/presentation-diagrams.js && node tools/presentation-png.cjs
//
// 세 벌을 만든다 (모두 2배 해상도):
//   png/              한지 바탕 · 제목·각주 포함 (3200×1800, 슬라이드 한 장 그대로)
//   png-투명/         바탕 투명 · 제목·각주 포함 (3200×1800) — PPT 슬라이드 위에 그대로 얹기
//   png-투명-그림만/  바탕 투명 · 제목·부제·띠·각주 없이 그림 부분만 잘라냄 — PPT 제목은 PPT에서 쓰기
// 투명 판은 선 위 라벨의 바탕을 한지색(#EFE9E1)으로 바꾼다. 한지 PPT 배경 기준이다 (상자 채움은 반투명이라 종이 결이 비침).
// 글꼴(Noto Sans KR)은 Google Fonts에서 받으므로 인터넷이 필요하다.
'use strict';
const path = require('path');
const fs = require('fs');
let chromium;
try { ({ chromium } = require('playwright')); } catch { console.error('playwright가 없습니다: npm i -g playwright && npx playwright install chromium'); process.exit(1); }
const dir = path.join(__dirname, '..', 'docs', '발표');
const figs = JSON.parse(fs.readFileSync(path.join(dir, 'figures.json'), 'utf8'));

const BASE = 'header{display:none}main{max-width:none;padding:0;gap:0}figure svg{width:1600px;border-radius:0;box-shadow:none}figcaption{display:none}';
const CLEAR = 'html,body,main,figure{background:transparent!important}svg .bg{fill:none!important}svg .stripe{display:none}svg .lbg:not(.tint){fill:#EFE9E1!important;opacity:.9!important}';
const MODES = [
  { out: 'png', css: BASE },
  { out: 'png-투명', css: BASE + CLEAR, transparent: true },
  { out: 'png-투명-그림만', css: BASE + CLEAR + 'svg .head,svg .foot{display:none}', transparent: true, crop: true },
];

(async () => {
  const browser = await chromium.launch();
  for (const m of MODES) {
    const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 2 });
    await page.goto('file://' + path.join(dir, '도식.html'));
    await page.evaluate(() => document.fonts.ready);
    await page.addStyleTag({ content: m.css });
    fs.mkdirSync(path.join(dir, m.out), { recursive: true });
    for (const f of figs) {
      const svg = page.locator(`#${f.id} svg`);
      if (m.crop) {
        // 그림 부분(.content)의 실제 경계로 viewBox를 줄인다 (가장자리 여백 16)
        await svg.evaluate((el) => {
          const bb = el.querySelector('.content').getBBox(), pad = 16;
          const [x, y, w, h] = [bb.x - pad, bb.y - pad, bb.width + pad * 2, bb.height + pad * 2];
          el.setAttribute('viewBox', `${x} ${y} ${w} ${h}`);
          el.style.width = `${w}px`;
        });
      }
      await svg.screenshot({ path: path.join(dir, m.out, path.basename(f.file)), omitBackground: !!m.transparent });
    }
    console.log(`${m.out}/ — ${figs.length}장`);
    await page.close();
  }
  await browser.close();
})();
