#!/usr/bin/env node
// docs/발표/도식.html의 그림을 슬라이드용 PNG(3200×1800)로 내보낸다. Playwright(크로미움)가 있어야 한다.
//   node tools/presentation-diagrams.js && node tools/presentation-png.cjs
// 글꼴(Noto Sans KR)은 Google Fonts에서 받으므로 인터넷이 필요하다.
'use strict';
const path = require('path');
const fs = require('fs');
let chromium;
try { ({ chromium } = require('playwright')); } catch { console.error('playwright가 없습니다: npm i -g playwright && npx playwright install chromium'); process.exit(1); }
const dir = path.join(__dirname, '..', 'docs', '발표');
const figs = JSON.parse(fs.readFileSync(path.join(dir, 'figures.json'), 'utf8'));
(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 2 });
  await page.goto('file://' + path.join(dir, '도식.html'));
  await page.evaluate(() => document.fonts.ready);
  await page.addStyleTag({ content: 'header{display:none}main{max-width:none;padding:0;gap:0}figure svg{width:1600px;border-radius:0;box-shadow:none}figcaption{display:none}' });
  fs.mkdirSync(path.join(dir, 'png'), { recursive: true });
  for (const f of figs) {
    await page.locator(`#${f.id} svg`).screenshot({ path: path.join(dir, f.file) });
    console.log(f.file);
  }
  await browser.close();
})();
