#!/usr/bin/env node
// 발표용 ERD 편집기 → docs/발표/erd-발표.html
//   node tools/erd-present.js
//
// docs/erd/jejari-erd.html(스키마 원본)을 그대로 복사하고 디자인만 발표 PPT(한지)에 맞춘다.
// 기능(확대·축소·이동·검색·그룹 필터·문서·내보내기)은 원본 코드 그대로라 똑같이 동작한다.
// 원본은 고치지 않는다 (docs/erd/를 바꾸면 서버 자동 배포가 멈추고, 팀이 쓰는 편집기라서).
//
// 사본에서 바꾸는 것:
//   1. 색·글꼴: 원본의 CSS 변수를 덮어쓰는 <style id="hanji">를 붙인다 (원본 CSS는 그대로)
//   2. 저장 키: 원본(fairrail-erd-v1)과 다른 키를 써서, 같은 브라우저에서 원본을 고쳐 둔 내용이나
//      옛 배치가 발표 화면에 섞이지 않게 한다. 항상 최신 스키마(패치 전부 적용)로 열린다
//   3. 밝은 화면 고정 (컴퓨터가 어두운 모드여도 한지 바탕)
// ERD가 바뀌면 이 명령만 다시 돌리면 된다. 같은 내용을 site/public/erd.html(jejari.pages.dev/erd)에도 쓴다.
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'docs/erd/jejari-erd.html');
const OUT = path.join(ROOT, 'docs/발표/erd-발표.html');
const SITE_OUT = path.join(ROOT, 'site/public/erd.html');
let html = fs.readFileSync(SRC, 'utf8');

const swap = (from, to, what) => {
  if (!html.includes(from)) throw new Error(`원본 구조가 바뀜 — ${what}를 찾지 못함: ${from.slice(0, 60)}`);
  html = html.replace(from, to);
};

// 종이 결 (inline SVG 잡음, 외부 파일 없음)
const NOISE = "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='240' height='240'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.85' numOctaves='3' stitchTiles='stitch'/%3E%3CfeColorMatrix values='0 0 0 0 .35 0 0 0 0 .27 0 0 0 0 .18 0 0 0 .09 0'/%3E%3C/filter%3E%3Crect width='240' height='240' filter='url(%23n)'/%3E%3C/svg%3E\")";

const TOKENS = `
  --bg:#E9E2D7; --canvas:#F1EBE2; --surface:#FBF8F2; --surface2:#F3EDE4;
  --fg:#2B2521; --muted:#6A6159; --line:#CBC1B4; --grid:#D2C6B6;
  --accent:#8E3A2E; --accent-fg:#FFFFFF; --link:#8E857C; --danger:#A3392B;
  --shadow:0 1px 2px rgba(60,40,20,.07),0 6px 16px rgba(60,40,20,.06);
  --g-ref:#7A6A4F; --g-member:#6E4B63; --g-auth:#8A6A3E; --g-resv:#8E3A2E;
  --g-event:#3F566F; --g-wait:#A8823A; --g-risk:#9B4A5A; --g-replay:#3F6B6E;
  --g-mongo:#4F6B4C; --g-redis:#B0503A; --g-synth:#6F7A3E; --g-ext:#6F6A64;
  --f-ui:"Noto Serif KR","Gowun Batang","Batang","AppleMyungjo",serif;
  --f-mono:"IBM Plex Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
  color-scheme:light;`.replace(/;/g, ' !important;').replace('color-scheme:light !important;', 'color-scheme:light !important;');

const HANJI = `<style id="hanji">
/* 발표용 한지 테마 (tools/erd-present.js가 붙임). 원본 CSS 변수만 덮어쓴다 */
:root,:root[data-theme="light"],:root[data-theme="dark"],:root:not([data-theme="light"]){${TOKENS}}
body{background-color:var(--bg);background-image:${NOISE}}
.brand h1{font-family:"Nanum Brush Script",var(--f-ui);font-weight:400;font-size:34px;letter-spacing:0;line-height:1}
.brand .meta{color:var(--muted)}
/* 각진 모서리 (PPT 액자와 맞춤) */
.btn,.search input,.zoombox,.zoombox button,.panel,.mbox,.samples,.rel-item,.hint,table.dt input{border-radius:4px}
.chip{border-radius:4px}
.stage{border-radius:4px;border-color:var(--frame,#7A746E)}
.stage::after{content:"";position:absolute;inset:0;pointer-events:none;background-image:${NOISE};z-index:0}
.world{z-index:1}
.zoombox,.hint{z-index:2}
.node{border-radius:3px;background:color-mix(in oklab,var(--surface) 92%,transparent)}
.node .nh{border-radius:3px 3px 0 0;background:color-mix(in oklab,var(--gc) 12%,var(--surface));border-top-width:3px}
.node .nn{font-weight:600;color:var(--fg)}
.node .nk{font-family:"Gowun Batang",var(--f-ui)}
.row .ct{color:color-mix(in oklab,var(--muted) 85%,var(--surface))}
.btn.primary{font-weight:700}
.lk{stroke-width:1.3}
.lk.on{stroke-width:2.2}
</style>
`;

// 1) 글꼴: 원본 IBM Plex Sans KR → 명조·붓글씨 (Mono는 유지)
swap('<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500&family=IBM+Plex+Sans+KR:wght@400;500;600;700&display=swap">',
  '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600&family=Noto+Serif+KR:wght@400;500;600;700;900&family=Gowun+Batang:wght@400;700&family=Nanum+Brush+Script&display=swap">',
  '글꼴 링크');
// 2) 한지 테마를 원본 <style> 바로 뒤에
swap('</style>\n', '</style>\n' + HANJI, '첫 </style>');
// 3) 밝은 화면 고정: 위 테마가 어두운 모드 규칙까지 !important로 덮어쓴다 (원본엔 <html> 태그가 없음)
// 4) 저장 키 분리
swap("const STORE='fairrail-erd-v1';", "const STORE='jejari-erd-present-v1'; // 발표용 사본: 원본(fairrail-erd-v1)과 저장을 섞지 않음", '저장 키');
// 5) 제목
swap('<title>제자리 ERD</title>', '<title>제자리 ERD · 발표</title>', '<title>');

// 6) 그룹 칩: 누르면 "그 영역만" (나머지는 흐리게 + 화면 맞춤), 같은 칩을 다시 누르면 전체.
//    Ctrl·⌘·Shift + 클릭은 원본처럼 하나씩 켜고 끄기 (여러 영역 같이 보기)
swap("if(b.classList.contains('chip')){ const g=b.dataset.g; hidden.has(g)?hidden.delete(g):hidden.add(g); if(sel&&hidden.has(byId(sel)?.g))sel=null; renderAll(); save(); return; }",
  "if(b.classList.contains('chip')){ const g=b.dataset.g, all=Object.keys(GROUPS); let fitTo=null;" +
  " if(e.ctrlKey||e.metaKey||e.shiftKey){ hidden.has(g)?hidden.delete(g):hidden.add(g); }" +
  " else if(!hidden.has(g)&&hidden.size===all.length-1){ hidden.clear(); fitTo=tables; }" +
  " else { hidden=new Set(all.filter(k=>k!==g)); fitTo=tables.filter(t=>t.g===g&&(showPlanned||!t.planned)); }" +
  " if(sel&&hidden.has(byId(sel)?.g))sel=null; renderAll(); if(fitTo&&fitTo.length)fit(fitTo); save(); return; }",
  '칩 클릭 처리');
swap('`<button class="chip${hidden.has(k)?\' off\':\'\'}" data-g="${k}" style="--gc:var(--g-${k})" aria-pressed="${!hidden.has(k)}">',
  '`<button class="chip${hidden.has(k)?\' off\':\'\'}" data-g="${k}" style="--gc:var(--g-${k})" aria-pressed="${!hidden.has(k)}" title="누르면 이 영역만 · 다시 누르면 전체 · Ctrl+클릭은 여러 영역">',
  '칩 버튼 마크업');

const ver = (html.match(/\{v:(\d+),tables:V\d+_TABLES,ops:V\d+_OPS\} \];/) || [])[1];
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, html);
// 문서 사이트 https://jejari.pages.dev/erd 에서 이 화면만 단독으로 뜨게 같은 내용을 둔다 (PPT에 띄우는 용도)
// 사이트 사본에는 임베드 표시를 붙인다: Canva·노션 등의 임베드는 Iframely를 거치는데, Iframely는 페이지가
// "나를 이 크기 iframe으로 넣어도 된다"고 알려 줄 때만(oEmbed 발견 링크 · Twitter player 카드) 링크 카드 대신 살아 있는 화면으로 넣는다.
// oEmbed 응답은 site/public/erd-oembed.json, 미리보기 그림은 site/public/erd-preview.png (docs/발표/png/03-erd-map.png 축소).
const SITE = 'https://jejari.pages.dev';
const EMBED_META = `
<meta name="description" content="제자리(명절 열차 공정 예매) ERD 발표용 화면">
<meta property="og:type" content="website">
<meta property="og:site_name" content="제자리">
<meta property="og:title" content="제자리 ERD">
<meta property="og:description" content="명절 열차 공정 예매 시스템 제자리의 ERD. 확대·이동·검색 가능">
<meta property="og:url" content="${SITE}/erd">
<meta property="og:image" content="${SITE}/erd-preview.png">
<meta property="og:image:width" content="1600">
<meta property="og:image:height" content="900">
<meta name="twitter:card" content="player">
<meta name="twitter:title" content="제자리 ERD">
<meta name="twitter:description" content="명절 열차 공정 예매 시스템 제자리의 ERD">
<meta name="twitter:image" content="${SITE}/erd-preview.png">
<meta name="twitter:player" content="${SITE}/erd">
<meta name="twitter:player:width" content="1600">
<meta name="twitter:player:height" content="900">
<link rel="alternate" type="application/json+oembed" href="${SITE}/erd-oembed.json" title="제자리 ERD">`;
const siteHtml = html.replace('<title>제자리 ERD · 발표</title>', '<title>제자리 ERD · 발표</title>' + EMBED_META);
if (siteHtml === html) throw new Error('사이트 사본에 임베드 표시를 넣을 <title>을 못 찾음');
fs.writeFileSync(SITE_OUT, siteHtml);
console.log(`docs/발표/erd-발표.html, site/public/erd.html — 스키마 v${ver} (원본: docs/erd/jejari-erd.html)`);
