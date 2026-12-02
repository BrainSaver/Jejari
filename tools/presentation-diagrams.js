#!/usr/bin/env node
// 발표용 도식 생성기 → docs/발표/도식.html (인라인 SVG 11장, 1600×900 = 16:9 슬라이드)
//   node tools/presentation-diagrams.js            HTML만 다시 만든다
//   node tools/presentation-png.cjs                 HTML의 그림을 슬라이드용 PNG(3200×1800)로 내보낸다
//
// 값은 손으로 옮겨 적지 않고 원천에서 읽는다: ERD는 docs/erd/jejari-erd.html(편집기 데이터·패치를 적용한 최종본),
// 정책 값은 그 DDL의 app_policy 예시 행. 그 밖의 숫자(측정·대회)는 출처 문서를 그림 아래 각주에 적는다.
// 구조가 바뀌면(서비스·토픽·상태) 이 파일의 해당 그림을 고친다.
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'docs', '발표');

// ───────────────────────────────────────── ERD 최종 스키마 (tools/erd-md.js와 같은 방법)
const html = fs.readFileSync(path.join(ROOT, 'docs/erd/jejari-erd.html'), 'utf8');
const src = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
const cut = (a, b) => { const i = src.indexOf(a); return src.slice(i, src.indexOf(b, i)); };
const api = new Function(`const document={querySelector:()=>null};
${cut('const GROUPS', 'function autoLayout')}${cut('function enumOf', 'function uniqueGroups')}
return {GROUPS, SEED_VERSION, fromSeed};`)();
const TABLES = api.fromSeed();
const T = Object.fromEntries(TABLES.map((t) => [t.id, t]));
const dbOf = (t) => t.db || api.GROUPS[t.g]?.db || 'Oracle';
const ddl = fs.readFileSync(path.join(ROOT, 'docs/erd/jejari-erd.ddl.sql'), 'utf8');
const POLICY = Object.fromEntries([...ddl.matchAll(/INSERT INTO app_policy \(policy_key, policy_value[^)]*\) VALUES \('([^']+)', '([^']*)'/g)].map((m) => [m[1], m[2]]));
const pol = (k) => { if (!(k in POLICY)) throw new Error('app_policy에 없음: ' + k); return POLICY[k]; };
const schemaVer = api.SEED_VERSION;

// ───────────────────────────────────────── 색 (frontend/src/styles/tokens.css와 같은 값)
const C = {
  // 한지 톤 (발표 PPT 디자인에 맞춤): 먹색 글자, 회갈색 선, 벽돌빛 강조, 오방색을 낮춘 저장소 색
  ink: '#2B2521', mut: '#5F5750', faint: '#8A817A', line: '#B9AFA4', line2: '#E4DCD0',
  paper: '#EFE9E1', card: '#FBF8F2', sign: '#A8823A', signT: '#F3EBD9', signD: '#8E3A2E',
  go: '#4F6B4C', goT: '#E4EADD', stop: '#8E3A2E', stopT: '#F2E2DB',
  blue: '#3F566F', blueT: '#E3E8ED', ora: '#9A6A33', oraT: '#F2E7D7', vio: '#6E4B63', vioT: '#EEE4EA',
  gray: '#ADA49A', grayT: '#ECE6DE', frame: '#7A746E',
};
// 저장소마다 한 색 (모든 그림에서 같게)
const STORE = {
  Oracle: [C.ora, C.oraT], Redis: [C.stop, C.stopT], Kafka: [C.ink, '#E7E1D8'], MongoDB: [C.go, C.goT],
  App: [C.blue, C.blueT], Ext: [C.mut, C.grayT], Ops: [C.vio, C.vioT], Client: [C.ink, C.card],
};

// ───────────────────────────────────────── SVG 도구
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** 글자 폭 어림 (한글·전각 1em, 그 밖 0.56em) — 라벨 바탕 상자 크기용 */
const textW = (s, size) => [...String(s)].reduce((w, ch) => w + (/[ᄀ-ᇿ　-鿿가-힯＀-￯·→←↔★✓①-⑳]/.test(ch) ? 1 : 0.56), 0) * size;

function txt(x, y, s, o = {}) {
  const { size = 16, fill = C.ink, weight = 500, anchor = 'start', family, italic } = o;
  const lines = Array.isArray(s) ? s : [s];
  const lh = o.lh || size * 1.35;
  return lines.map((l, i) => `<text x="${x}" y="${y + i * lh}" font-size="${size}" fill="${fill}" font-weight="${weight}" text-anchor="${anchor}"${family ? ` font-family="${family}"` : ''}${italic ? ' font-style="italic"' : ''}>${esc(l)}</text>`).join('');
}
/** 상자: 제목(굵게) + 줄들. o.store로 색, o.dash로 점선 */
function box(x, y, w, h, o = {}) {
  const [stroke, fill] = o.color ? [o.color, o.fill || C.card] : STORE[o.store || 'Client'];
  const r = o.r ?? 4;
  let s = `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${o.fill || fill}" fill-opacity="0.6" stroke="${stroke}" stroke-width="${o.sw || 1.6}"${o.dash ? ' stroke-dasharray="7 5"' : ''}/>`;
  const pad = o.pad ?? 14;
  const anchor = o.center ? 'middle' : 'start';
  const tx = o.center ? x + w / 2 : x + pad;
  let ty = y + (o.titleSize || 19) + (o.top ?? 10);
  if (o.title) { s += txt(tx, ty, o.title, { size: o.titleSize || 19, weight: 800, fill: o.titleColor || C.ink, anchor }); ty += (o.gap ?? 8); }
  if (o.lines) {
    const size = o.size || 15;
    s += txt(tx, ty + size + 2, o.lines, { size, fill: '#4A433D', anchor, lh: o.lh || size * 1.45, family: "'Gowun Batang', serif", weight: 400 });
  }
  return s;
}
function pill(x, y, s, o = {}) { // 작은 꼬리표
  const size = o.size || 13, w = textW(s, size) + 14;
  const ax = o.anchor === 'end' ? x - w : x;
  return `<rect x="${ax}" y="${y - size - 3}" width="${w}" height="${size + 9}" rx="3" fill="${o.fill || C.stop}"/>` + txt(ax + w / 2, y + 1, s, { size, weight: 700, fill: o.color || '#FFFFFF', anchor: 'middle' });
}
/** 화살표: 점 목록, 라벨은 o.at(점) 또는 첫 구간 가운데 */
function arrow(pts, o = {}) {
  const color = o.color || C.ink;
  const id = markerId(color);
  const d = pts.map((p) => p.join(',')).join(' ');
  let s = `<polyline points="${d}" fill="none" stroke="${color}" stroke-width="${o.sw || 2.2}"${o.dash ? ' stroke-dasharray="7 5"' : ''} marker-end="url(#${id})"${o.both ? ` marker-start="url(#${id}s)"` : ''} stroke-linejoin="round"/>`;
  if (o.label) {
    const [ax, ay] = o.at || [(pts[0][0] + pts[1][0]) / 2, (pts[0][1] + pts[1][1]) / 2];
    s += label(ax, ay + (o.dy ?? -9), o.label, { size: o.size || 14, color: o.lcolor || color, anchor: o.anchor });
  }
  return s;
}
function label(x, y, s, o = {}) { // 바탕을 깐 라벨 (선 위에 올려도 읽히게)
  const size = o.size || 14, lines = Array.isArray(s) ? s : [s];
  const w = Math.max(...lines.map((l) => textW(l, size))) + 10, h = lines.length * size * 1.3 + 4;
  const anchor = o.anchor || 'middle';
  const bx = anchor === 'middle' ? x - w / 2 : anchor === 'end' ? x - w : x;
  return `<rect class="${o.bg ? 'lbg tint' : 'lbg'}" x="${bx}" y="${y - size - 1}" width="${w}" height="${h}" rx="4" fill="${o.bg || C.paper}" opacity="0.94"/>` +
    txt(anchor === 'middle' ? x : anchor === 'end' ? x - 5 : x + 5, y, lines, { size, weight: 700, fill: o.color || C.ink, anchor, lh: size * 1.3 });
}
const usedMarkers = new Set();
const markerId = (color) => { usedMarkers.add(color); return 'm' + color.slice(1); };
function markers() {
  const m = [...usedMarkers].map((c) => `<marker id="m${c.slice(1)}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="${c}"/></marker>` +
    `<marker id="m${c.slice(1)}s" viewBox="0 0 10 10" refX="1" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="${c}"/></marker>`).join('');
  usedMarkers.clear();
  return m;
}
/** 슬라이드 한 장: 바탕·제목·부제·각주 */
function slide(id, title, sub, body, foot, claim) {
  const inner = body;
  return {
    id, title, claim,
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 900" role="img" aria-label="${esc(claim)}" font-family="'Noto Serif KR', 'Nanum Myeongjo', 'AppleMyungjo', serif">` +
      `<defs>${markers()}</defs>` +
      `<rect class="bg" width="1600" height="900" fill="${C.paper}"/>` +
      `<g class="stripe"><rect x="5" y="5" width="1590" height="890" fill="none" stroke="${C.frame}" stroke-width="2"/><rect x="10" y="10" width="1580" height="880" fill="none" stroke="${C.frame}" stroke-width="0.8"/></g>` +
      `<g class="head">${txt(40, 72, title, { size: 46, weight: 400, family: "'Nanum Brush Script', cursive" })}${txt(40, 104, sub, { size: 18, fill: C.mut, family: "'Gowun Batang', serif" })}</g>` +
      `<g class="content">${inner}</g>` +
      `<g class="foot">${txt(40, 878, foot, { size: 13, fill: C.faint })}${txt(1560, 878, `제자리 · ERD v${schemaVer} · ${new Date().toISOString().slice(0, 10)}`, { size: 13, fill: C.faint, anchor: 'end' })}</g>` +
      '</svg>',
  };
}
const legendStore = (x, y, names) => names.map((n, i) => {
  const [s, f] = STORE[n];
  const lx = x + i * 150;
  return `<rect x="${lx}" y="${y - 13}" width="18" height="18" rx="4" fill="${f}" stroke="${s}" stroke-width="2"/>` + txt(lx + 26, y + 1, { App: '앱', Ext: '외부', Ops: '관측·모델', Client: '화면' }[n] || n, { size: 14, fill: C.mut, weight: 700 });
}).join('');

const FIGS = [];

// ═════════════════════════════════════════ 1. 시스템 구조 (논리)
{
  let b = '';
  // 화면
  b += box(40, 150, 200, 130, { title: '사용자 화면', lines: ['React 19 · Vite', '검색 → 대기열 →', '좌석 → 결제 → 내역'] });
  b += box(40, 310, 200, 110, { title: '관리자 화면', lines: ['A-01 ~ A-11', '현황·관제·위험·녹화'] });
  b += box(40, 450, 200, 110, { title: '봇·매크로', lines: ['대회 봇·시연 매크로', '사람과 같은 입구'], color: C.stop, fill: C.stopT, dash: true });
  // Caddy
  b += box(300, 150, 170, 410, { title: 'Caddy', lines: ['HTTPS', "(Let's Encrypt)", '', '/actuator 차단', '/grafana →', '  Grafana', '/api/macro →', '  시연 실행기', '나머지 →', '  앱 :8080'], store: 'Ext' });
  b += arrow([[240, 215], [300, 215]], { label: 'HTTPS' });
  b += arrow([[240, 365], [300, 365]]);
  b += arrow([[240, 505], [300, 505]], { color: C.stop, dash: true });
  // 앱
  b += box(520, 130, 560, 650, { title: '제자리 앱 — Spring Boot 4 · Java 21', titleColor: C.blue, store: 'App' });
  const mods = [
    ['회원·인증', 'JWT · Argon2id · 로그인 대기실'], ['열차 조회', '역·운행·운임·좌석 배치도'],
    ['대기열', '순번 · 입장 ' + pol('queue.admit_per_sec') + '명/초 · 토큰 ' + pol('queue.pass_ttl_sec') / 60 + '분'], ['좌석 선점', 'Redis Lua 1차 → Oracle PK 최종'],
    ['결제', '위험 판정 · 캡챠 · PG 3초 한도'], ['취소·환불·취소표', '위약금 · 대기자에게 먼저'],
    ['단체 예매', '할당석 · 승인 · 위약금'], ['위험 점수', '규칙 15개 · 1분 배치 · 즉시 차단'],
    ['관리자', '현황·관제·케이스·녹화 재생'], ['행동 로그 발행', '메모리 큐 5만 → 디스크 예비'],
    ['outbox 릴레이', '16샤드 · 0.2초마다 · 순서 유지'], ['Kafka 소비자', '좌석 정리·알림·위험 신호·적재'],
  ];
  mods.forEach(([t, l], i) => {
    const x = 540 + (i % 2) * 265, y = 180 + Math.floor(i / 2) * 86;
    b += box(x, y, 250, 74, { title: t, lines: [l], titleSize: 17, size: 14, gap: 2, color: C.blue, fill: C.card, sw: 1.5, top: 8 });
  });
  b += txt(540, 722, '스케줄러: 판매 오픈 · 선점 만료 1초 · 운행 이어 넣기 · 환불 재시도 · 캡챠 마감', { size: 14, fill: C.blue, weight: 700 });
  b += txt(540, 748, '앱이 바로 막는 것: 토큰 없는 좌석 API · 사람보다 빠른 단계 · 결제 때 위험 점수 ≥ 80', { size: 14, fill: C.mut });
  b += arrow([[470, 355], [520, 355]], { label: ':8080' });
  // 저장소
  b += box(1170, 130, 220, 140, { title: 'Redis 7.4', store: 'Redis', lines: ['대기열 ZSET · 입장 토큰', '좌석·한도 1차 (Lua)', '위험 점수 캐시 · 리스', 'noeviction · AOF 1초'], size: 14 });
  b += box(1170, 290, 220, 140, { title: 'Oracle 23 Free', store: 'Oracle', lines: ['돈·좌석·예약의 원본', `테이블 ${TABLES.filter((t) => dbOf(t) === 'Oracle' && !t.planned).length}개 · 제약으로 최종 판정`, 'outbox · inbox · saga', '커넥션 풀 20'], size: 14 });
  b += box(1170, 450, 220, 140, { title: 'Kafka 4.1 (KRaft)', store: 'Kafka', lines: ['예약 12 · 취소표 6', '행동 로그 12 · 녹화 6', '(파티션) · 7일 보관', '격리 보관함 .DLT 30일'], size: 14 });
  b += box(1170, 610, 220, 140, { title: 'MongoDB 8.0', store: 'MongoDB', lines: ['행동 로그 · 대기열 기록', '화면 녹화 · 증거 동결', '모델 점수 · 학습 피처', `컬렉션 ${TABLES.filter((t) => dbOf(t) === 'MongoDB').length}개 · TTL 자동 삭제`], size: 14 });
  b += arrow([[1080, 200], [1170, 200]], { label: 'Lua 스크립트', both: true });
  b += arrow([[1080, 360], [1170, 360]], { label: 'JDBC', both: true });
  b += arrow([[1080, 500], [1170, 500]], { label: '발행 acks=all' });
  b += arrow([[1170, 545], [1080, 545]], { label: '소비', dy: 22 });
  b += arrow([[1080, 680], [1170, 680]], { label: '적재 (묶음)' });
  // 오른쪽: 관측 · 외부 · 모델
  b += box(1410, 130, 160, 200, { title: '관측', store: 'Ops', lines: ['Prometheus', '  5초마다 수집', 'Grafana 경보', '  → Discord', '정합성 점검', '  매시 41분'], size: 14 });
  b += box(1410, 350, 160, 230, { title: '외부', store: 'Ext', dash: true, lines: ['모의 PG', '  (승인 3초 한도)', 'Turnstile 캡챠', 'TAGO 공공데이터', '  (매일 04:30)', 'Groq 챗봇'], size: 14 });
  b += box(1410, 610, 160, 140, { title: '위험 점수 모델', store: 'Ops', lines: ['Python', '매시 17분 채점', '일 03:20 재학습', '보조 의견만'], size: 14, titleSize: 17 });
  b += arrow([[1410, 665], [1390, 665]], { both: true });
  b += legendStore(40, 836, ['App', 'Redis', 'Oracle', 'Kafka', 'MongoDB', 'Ops', 'Ext']);
  FIGS.push(slide('system', '시스템 구조 — 무엇이 무엇과 이야기하나',
    '모든 요청은 Caddy를 지나 앱 하나로. 빠른 1차 판정은 Redis, 돈과 좌석의 원본은 Oracle, 나중 일은 Kafka, 쌓이는 로그는 MongoDB',
    b, '출처: compose.yaml · deploy/compose.server.yaml · deploy/Caddyfile · application.yml · docker/kafka/create-topics.sh',
    '브라우저 → Caddy → Spring Boot 앱 한 대가 Redis·Oracle·Kafka·MongoDB와 이야기하는 구조'));
}

// ═════════════════════════════════════════ 2. 배포 구조 (물리) + 배포 흐름
{
  let b = '';
  // 왼쪽: 사람·GitHub
  b += box(40, 190, 230, 110, { title: '발표장 · 팀원 브라우저', lines: ['https://도메인', '(인터넷에 열린 포트: 443)'], size: 14, titleSize: 17 });
  b += box(40, 340, 230, 80, { title: '팀원 PC 5대', lines: ['이름 브랜치 → main'], size: 14 });
  b += box(40, 455, 230, 70, { title: 'GitHub main', lines: ['공개 저장소'], size: 14 });
  b += box(40, 560, 230, 180, { title: 'GitHub Actions CI', lines: ['Gradle 빌드·단위 테스트', 'ERD 검사 (FAIL 0)', '공공데이터 시드 대조', '화면 테스트·빌드', '(E2E·통합은 수동 실행)'], size: 14 });
  b += box(40, 770, 230, 76, { title: '문서 사이트', lines: ['Cloudflare Pages'], size: 14, store: 'Ext', titleSize: 17 });
  b += arrow([[155, 420], [155, 455]], { label: 'push', at: [163, 445], anchor: 'start', dy: 0 });
  b += arrow([[155, 525], [155, 560]], { label: '커밋마다', at: [163, 550], anchor: 'start', dy: 0 });
  // VM
  b += box(330, 130, 1240, 726, { title: 'GCP VM 한 대 — e2-standard-4 (4 vCPU · 16 GB · 서울 리전) · Ubuntu 24.04', color: C.ink, fill: '#F6F1EA', sw: 2.5 });
  // 요청 경로: Caddy → 앱 → 저장소
  b += box(360, 190, 240, 110, { title: 'caddy (컨테이너)', lines: ['host 네트워크 · 443', "HTTPS 인증서 자동 갱신", '/actuator 외부 차단'], store: 'Ext', size: 13.5, titleSize: 17 });
  b += box(670, 190, 250, 110, { title: 'jejari@8080 (systemd)', lines: ['앱 jar · Java 21 · Xmx 1 GB', 'TZ=Asia/Seoul 필수', '(다르면 기동 거부)'], store: 'App', size: 13.5, titleSize: 17 });
  b += arrow([[270, 245], [360, 245]], { label: 'HTTPS' });
  b += arrow([[600, 245], [670, 245]], { label: ':8080' });
  b += arrow([[920, 245], [960, 245]], {});
  
  // 타이머
  b += box(360, 330, 560, 190, { title: 'systemd 타이머 (서버가 스스로 도는 일)', color: C.blue, fill: C.blueT, titleSize: 17 });
  const timers = [['자동 배포 (CI 성공 커밋만)', '10분마다'], ['정합성 점검 10항목 → 경보', '매시 41분'], ['위험 점수 모델 보조 의견', '매시 17분'], ['모델 재학습 (꺼진 후보로)', '일요일 03:20'], ['TAGO 실제 KTX 시간표', '매일 04:30']];
  timers.forEach(([n, w], i) => { b += txt(380, 392 + i * 26, n, { size: 14.5, fill: C.ink, weight: 700 }) + txt(900, 392 + i * 26, w, { size: 14.5, fill: C.mut, anchor: 'end' }); });
  // 배포 한 번
  b += box(360, 550, 560, 286, { title: '자동 배포 한 번 (auto-deploy.sh → deploy.sh)', color: C.go, fill: C.goT, titleSize: 17 });
  const steps = ['① main 최근 5개 중 CI가 성공한 가장 새 커밋', '② 문서만 바뀌었으면 빌드 없이 "반영됨"', '③ ERD·DDL·시드·DB 패치·compose·Caddy가', '\u00a0\u00a0\u00a0\u00a0바뀌었으면 BLOCKED → A-08에서 승인', '④ gradlew bootJar (화면 빌드 포함)', '⑤ jejari@8080 재시작 → /actuator/health', '⑥ 상태를 Pushgateway로 → 멈추면 경보'];
  b += txt(380, 610, steps, { size: 15, fill: C.ink, lh: 31 });
  b += arrow([[270, 650], [360, 650]], { color: C.blue, dash: true, label: 'CI 결과', lcolor: C.blue });
  // docker
  b += box(960, 190, 580, 646, { title: 'docker compose (저장소·관측)', color: C.ink, fill: '#F1EBE2', titleSize: 17 });
  const cs = [
    ['oracle-free 23', '127.0.0.1:1521 · DB RAM 2 GB', 'Oracle'], ['redis 7.4', '127.0.0.1:6379 · noeviction', 'Redis'],
    ['kafka 4.1 + kafka-init', '127.0.0.1:9092 · 토픽 미리 생성', 'Kafka'], ['mongo 8.0', '127.0.0.1:27017', 'MongoDB'],
    ['prometheus · pushgateway', '127.0.0.1:9090 · 9091', 'Ops'], ['grafana', '127.0.0.1:3000 → /grafana', 'Ops'],
    ['redis-exporter', 'Redis 지표 → Prometheus', 'Ops'], ['jejari-ml (docker run)', '모델 채점·재학습 때만 잠깐', 'Ops'],
    ['macro (demo 프로필)', '발표 때만 켬 → 끝나면 stop', 'Ext'], ['mock-pg (pg 프로필)', '결제 부하 시험 때만', 'Ext'],
  ];
  cs.forEach(([n, d, st], i) => {
    const x = 980 + (i % 2) * 280, y = 236 + Math.floor(i / 2) * 104;
    b += box(x, y, 260, 88, { title: n, lines: [d], store: st, titleSize: 16, size: 13.5, dash: i >= 7 });
  });
  b += txt(1250, 812, '데이터베이스 포트는 모두 127.0.0.1에만 — 밖에서 열리는 포트는 443 하나', { size: 14, weight: 800, fill: C.stop, anchor: 'middle' });
  FIGS.push(slide('deploy', '배포 구조 — 클라우드 VM 한 대에 전부',
    '앱은 systemd, 저장소·관측은 docker compose. 배포는 사람이 아니라 10분마다 도는 타이머가 CI를 통과한 커밋만 올린다',
    b, '출처: deploy/README.md · deploy/auto-deploy.sh · deploy/jejari-*.timer · deploy/model-refresh.sh · deploy/compose.server.yaml · compose.yaml · .github/workflows/ci.yml',
    'GCP VM 한 대 안에 systemd 앱과 docker compose 컨테이너, 그리고 CI 성공 커밋만 올리는 자동 배포 흐름'));
}

// ═════════════════════════════════════════ 3. ERD 전체 지도
{
  let b = '';
  const groups = Object.entries(api.GROUPS);
  const nOra = TABLES.filter((t) => dbOf(t) === 'Oracle' && !t.planned).length;
  const nMongo = TABLES.filter((t) => dbOf(t) === 'MongoDB').length;
  const nPlanned = TABLES.filter((t) => t.planned).length;
  const nCols = TABLES.reduce((n, t) => n + t.cols.length, 0);
  const nFk = TABLES.reduce((n, t) => n + t.cols.filter((c) => c.fk && T[c.fk]).length, 0);
  b += txt(40, 140, `테이블 ${TABLES.length}개 (Oracle ${nOra} · MongoDB ${nMongo} · Redis 1 · 확장 예정 ${nPlanned})  ·  컬럼 ${nCols}개  ·  관계 ${nFk}개  ·  패치 v3 → v${schemaVer}`, { size: 18, weight: 800 });
  const W = 372, GAP = 12, X0 = 40, Y0 = 162;
  const cols = [[], [], [], []];
  // 높이를 계산해 4열에 균형 있게 (영역 순서 유지)
  const items = groups.map(([k, g]) => {
    const ts = TABLES.filter((t) => t.g === k);
    const names = ts.map((t) => (t.planned ? '┄' : '') + t.id + (t.id === 'seat_inventory' ? '★' : ''));
    const lines = []; let cur = '';
    for (const n of names) { const next = cur ? cur + '  ' + n : n; if (next.length * 9 > W - 28) { lines.push(cur); cur = n; } else cur = next; }
    if (cur) lines.push(cur);
    const stores = [...new Set(ts.map(dbOf))];
    return { k, name: g.name || g.label || k, ts, lines, stores, h: 50 + lines.length * 22 + 12 };
  });
  const colH = [0, 0, 0, 0];
  const order = [['ref', 'member', 'ext'], ['auth', 'resv'], ['event', 'wait', 'risk', 'synth'], ['replay', 'mongo', 'redis']];
  order.forEach((ks, ci) => ks.forEach((k) => cols[ci].push(items.find((i) => i.k === k))));
  if (items.length !== order.flat().length) throw new Error('영역 수가 바뀜: order를 고치세요');
  cols.forEach((list, ci) => {
    let y = Y0;
    list.forEach((it) => {
      const st = it.stores.includes('Oracle') ? 'Oracle' : it.stores[0];
      const [stroke, fill] = STORE[st] || STORE.Ext;
      const x = X0 + ci * (W + GAP);
      b += `<rect x="${x}" y="${y}" width="${W}" height="${it.h}" rx="4" fill="${fill}" fill-opacity="0.6" stroke="${stroke}" stroke-width="1.6"/>`;
      b += txt(x + 14, y + 28, it.name, { size: 18, weight: 900 });
      b += txt(x + W - 14, y + 28, `${it.stores.join(' · ')} · ${it.ts.length}`, { size: 13.5, weight: 800, fill: stroke, anchor: 'end' });
      b += txt(x + 14, y + 56, it.lines, { size: 15, fill: C.ink, family: "'JetBrains Mono','D2Coding',monospace", lh: 22 });
      y += it.h + GAP; colH[ci] = y;
    });
  });
  const maxY = Math.max(...colH);
  if (maxY > 640) throw new Error('ERD 지도가 넘침: ' + maxY);
  // 저장소마다 무엇을 왜 (DDL에서 센 값)
  const nCheck = (ddl.match(/CHECK \(/g) || []).length, nFkC = (ddl.match(/FOREIGN KEY/g) || []).length;
  const nIdx = (ddl.match(/CREATE (UNIQUE )?INDEX/g) || []).length, nSeq = (ddl.match(/CREATE SEQUENCE/g) || []).length;
  const nKeys = T.redis_keys.cols.length;
  const why = [
    ['Oracle', `돈·좌석·예약 — 테이블 ${nOra}`, [`DB가 최종 판정: FK ${nFkC} · CHECK ${nCheck} · 인덱스 ${nIdx} · 시퀀스 ${nSeq}`, '상태 코드는 CHECK로, 중복 예약은 PK로 막음', 'DDL은 ERD 편집기에서 생성 (손으로 안 고침)']],
    ['MongoDB', `쌓이는 로그 — 컬렉션 ${nMongo}`, ['요청마다 쌓이는 행동 로그·대기열 기록·화면 녹화', 'TTL로 자동 삭제 (법적 보존은 legal_hold)', '예매 DB(Oracle)에 부하를 섞지 않으려고 분리']],
    ['Redis', `순간 판정 — 키 패턴 ${nKeys}`, ['대기열 · 좌석 키 · 매수 한도 · 입장 토큰 · 점수 캐시', '원본이 아님: 날아가면 DB 값으로 다시 채움', 'noeviction — 메모리가 차도 몰래 지우지 않음']],
  ];
  why.forEach(([st, t, ls], i) => { b += box(40 + i * 513, 664, 497, 180, { title: t, store: st, lines: ls, size: 15, titleSize: 19, lh: 27 }); });
  b += txt(1560, 140, '★ 중복 예약을 막는 테이블 · ┄ 확장 예정(DDL 제외)', { size: 14, fill: C.mut, anchor: 'end' });
  FIGS.push(slide('erd-map', 'ERD 한눈에 — 12개 영역, 저장소 3종',
    '돈·좌석·예약은 Oracle(제약으로 판정), 대량 행동 로그·녹화는 MongoDB, 순간 판정 값은 Redis. 테두리 색 = 주 저장소',
    b, '출처: docs/erd/jejari-erd.html (편집기 데이터 + 패치를 모두 적용한 최종본) · node tools/check-erd.js FAIL 0',
    `65개 테이블을 12개 영역으로 나눈 ERD 지도`));
}

// ═════════════════════════════════════════ ERD 상세 그림 공용: 표 상자 + FK 선
function erdFigure(spec) {
  // spec.cols: [[x, [[id, [컬럼…]], …]], …]   컬럼 이름 뒤 '!'면 강조
  let b = '';
  const pos = {};
  const W = spec.w || 330, RH = spec.rh || 21, HEAD = 32;
  for (const [x, list] of spec.cols) {
    let y = spec.y0 || 140;
    for (const [id, cols, extra] of list) {
      const t = T[id]; if (!t) throw new Error('표 없음: ' + id);
      const rows = cols.map((name) => {
        const strong = name.endsWith('!'); const n = name.replace('!', '');
        const c = t.cols.find((cc) => cc.name === n); if (!c) throw new Error(`${id}.${n} 없음`);
        return { c, strong };
      });
      const h = HEAD + rows.length * RH + (extra ? RH : 0) + 8;
      const st = dbOf(t);
      const [stroke, fill] = STORE[st];
      const isStar = id === 'seat_inventory';
      b += `<rect x="${x}" y="${y}" width="${W}" height="${h}" rx="4" fill="${C.card}" fill-opacity="0.62" stroke="${isStar ? C.stop : stroke}" stroke-width="${isStar ? 3 : 1.6}"${st === 'MongoDB' ? ' stroke-dasharray="7 4"' : ''}/>`;
      b += `<path d="M${x + 0.8} ${y + 4.8} a4 4 0 0 1 4 -4 h${W - 9.6} a4 4 0 0 1 4 4 v${HEAD - 4.8} h-${W - 1.6} z" fill="${fill}"/>`;
      b += txt(x + 12, y + 23, id + (isStar ? ' ★' : ''), { size: 16, weight: 900, family: "'JetBrains Mono','D2Coding',monospace" });
      b += txt(x + W - 10, y + 23, t.ko, { size: 13, weight: 700, fill: stroke, anchor: 'end' });
      const rowY = {};
      rows.forEach(({ c, strong }, i) => {
        const ry = y + HEAD + i * RH + 15;
        rowY[c.name] = ry - 5;
        const keys = c.keys.split(',').filter((k) => k === 'PK' || k === 'FK' || k === 'UQ');
        const kt = keys.join(' ');
        b += txt(x + 12, ry, kt, { size: 11.5, weight: 900, fill: keys.includes('PK') ? C.signD : keys.includes('FK') ? C.blue : C.mut });
        b += txt(x + 62, ry, c.name, { size: 14, weight: strong ? 900 : 600, fill: C.ink, family: "'JetBrains Mono','D2Coding',monospace" });
        const right = c.fk ? '→ ' + c.fk : (c.desc && /^[A-Z_]+( \/ [A-Z_]+)+/.test(c.desc) ? c.desc.match(/^[A-Z_]+( \/ [A-Z_]+)+/)[0].replace(/ \/ /g, '·') : c.type);
        const room = W - 10 - (62 + c.name.length * 8.8) - 26; // 이름 끝에서 오른쪽 끝까지
        let r = right;
        while (r.length > 1 && textW(r, 11.5) * 1.12 > room) r = r.slice(0, -1);
        if (r !== right) r = r.replace(/[·\s]+$/, '') + '…';
        b += txt(x + W - 10, ry, r, { size: 11.5, fill: c.fk ? C.blue : C.faint, anchor: 'end', weight: c.fk ? 700 : 500 });
      });
      if (extra) b += txt(x + 12, y + HEAD + rows.length * RH + 15, extra, { size: 12, fill: C.mut, weight: 700 });
      pos[id] = { x, y, w: W, h, rowY };
      if (y + h > 868) throw new Error(`ERD 상자가 넘침: ${id} ${y + h}`);
      y += h + (spec.gap || 14);
    }
  }
  // FK 선: [출발표, 컬럼, 도착표, 엘보 x 오프셋]
  for (const [from, col, to, off = 0, color] of spec.links || []) {
    const a = pos[from], z = pos[to]; if (!a || !z) throw new Error('선 대상 없음 ' + from + '→' + to);
    const fy = a.rowY[col] ?? a.y + 17;
    const ty = z.y + 17;
    const lc = color || '#8E857C';
    if (Math.abs(a.x - z.x) < 5) { // 같은 열: 왼쪽 바깥으로 돌아감
      const gx = a.x - 14 - off;
      b += `<polyline points="${a.x},${fy} ${gx},${fy} ${gx},${ty} ${z.x - 2},${ty}" fill="none" stroke="${lc}" stroke-width="1.8" marker-end="url(#${markerId(lc)})"/>`;
    } else if (z.x > a.x) { // 오른쪽 표를 참조
      const x1 = a.x + a.w, x2 = z.x, mx = (x1 + x2) / 2 + off;
      b += `<polyline points="${x1},${fy} ${mx},${fy} ${mx},${ty} ${x2 - 2},${ty}" fill="none" stroke="${lc}" stroke-width="1.8" marker-end="url(#${markerId(lc)})"/>`;
    } else { // 왼쪽 표를 참조
      const x1 = a.x, x2 = z.x + z.w, mx = (x1 + x2) / 2 + off;
      b += `<polyline points="${x1},${fy} ${mx},${fy} ${mx},${ty} ${x2 + 2},${ty}" fill="none" stroke="${lc}" stroke-width="1.8" marker-end="url(#${markerId(lc)})"/>`;
    }
    b += `<circle cx="${Math.abs(a.x - z.x) < 5 ? a.x : z.x > a.x ? a.x + a.w : a.x}" cy="${fy}" r="3.5" fill="${lc}"/>`;
  }
  return b;
}

// ═════════════════════════════════════════ 4. ERD 상세 — 예매 핵심
{
  const b = erdFigure({
    w: 360, y0: 150, gap: 10,
    cols: [
      [40, [
        ['station', ['station_id', 'station_name']],
        ['route', ['route_id', 'origin_station_id', 'dest_station_id']],
        ['route_station', ['route_id', 'station_id', 'station_order']],
        ['train', ['train_id', 'train_no', 'route_id']],
        ['train_car', ['train_id', 'car_no', 'car_type_code']],
        ['car_type', ['car_type_code', 'seat_grade']],
      ]],
      [430, [
        ['seat', ['seat_id', 'train_id', 'car_no', 'seat_no', 'seat_grade'], 'UNIQUE(train_id, car_no, seat_no)'],
        ['train_run', ['run_id', 'train_id', 'sale_event_id', 'run_date', 'sale_open_at', 'status'], 'UNIQUE(train_id, run_date)'],
        ['train_stop', ['run_id', 'station_id', 'stop_order']],
        ['sale_event', ['sale_event_id', 'sale_open_at']],
      ]],
      [820, [
        ['seat_inventory', ['run_id!', 'seat_id!', 'segment_no!', 'reservation_id', 'status']],
        ['reservation', ['reservation_id', 'member_id', 'run_id', 'status!', 'pay_deadline_at', 'idempotency_key', 'version'], 'UNIQUE(member_id, idempotency_key)'],
        ['reservation_seat', ['reservation_id', 'seat_id', 'ticket_no']],
        ['purchase_counter', ['scope!', 'scope_ref_id!', 'ci_hash!', 'seat_count']],
      ]],
      [1210, [
        ['member', ['member_id', 'email', 'ci_hash', 'status']],
        ['payment_method', ['method_id', 'member_id']],
        ['payment', ['payment_id', 'reservation_id', 'method_id', 'status', 'idempotency_key']],
        ['cancellation', ['cancel_id', 'reservation_id', 'cancel_fee', 'refund_amount']],
        ['waitlist', ['waitlist_id', 'member_id', 'run_id', 'priority_at', 'offered_reservation_id', 'status']],
      ]],
    ],
    links: [
      ['route', 'origin_station_id', 'station', 0], ['route_station', 'route_id', 'route', 6], ['train', 'route_id', 'route', 12],
      ['train_car', 'train_id', 'train', 0], ['train_car', 'car_type_code', 'car_type', 6],
      ['seat', 'train_id', 'train', -6], ['train_run', 'train_id', 'train', 4], ['train_stop', 'station_id', 'station', 12],
      ['train_run', 'sale_event_id', 'sale_event', 0], ['train_stop', 'run_id', 'train_run', 6],
      ['seat_inventory', 'run_id', 'train_run', -6, C.ora], ['seat_inventory', 'seat_id', 'seat', 4, C.ora], ['seat_inventory', 'reservation_id', 'reservation', 0, C.ora],
      ['reservation', 'run_id', 'train_run', 12], ['reservation_seat', 'reservation_id', 'reservation', 6], ['reservation_seat', 'seat_id', 'seat', -12],
      ['reservation', 'member_id', 'member', -8], ['payment', 'reservation_id', 'reservation', 0], ['cancellation', 'reservation_id', 'reservation', 8],
      ['payment_method', 'member_id', 'member', 0], ['payment', 'method_id', 'payment_method', 6], ['waitlist', 'offered_reservation_id', 'reservation', 16],
    ],
  });
  FIGS.push(slide('erd-core', 'ERD 상세 ① — 예매 핵심 (Oracle)',
    '중복 예약은 seat_inventory의 PK(run_id, seat_id, segment_no)가 최종으로 막는다. 매수 한도는 purchase_counter의 조건부 UPDATE',
    b + `<g>${txt(1560, 136, 'PK 기본키 · FK 외래키 · UQ 유니크 · 선은 FK (화살표 = 참조 대상) · 오른쪽 = 참조 표 또는 허용값', { size: 13, fill: C.mut, anchor: 'end' })}</g>`,
    '출처: docs/erd/jejari-erd.html 최종 스키마 (컬럼은 키·판정에 쓰는 것만, 전체 580개는 docs/Jejari_ERD.md) · 운임(fare)·정책 표 생략',
    '예매 핵심 Oracle 테이블과 FK 관계, seat_inventory PK가 중복 예약의 최종 방어선'));
}

// ═════════════════════════════════════════ 5. ERD 상세 — 신뢰성·위험 점수·녹화
{
  const b = erdFigure({
    w: 360, y0: 150, gap: 10,
    cols: [
      [40, [
        ['outbox_event', ['event_id', 'seq!', 'partition_key', 'shard_no!', 'event_type', 'status'], 'shard_no = ORA_HASH(TO_CHAR(key), 15)'],
        ['processed_event', ['consumer_group!', 'event_id!', 'processed_at'], 'Inbox: PK 중복이면 이미 처리 → 건너뜀'],
        ['saga_instance', ['saga_id', 'reservation_id', 'current_step', 'status']],
        ['reservation_history', ['history_id', 'reservation_id', 'to_status', 'actor_type']],
      ]],
      [430, [
        ['reservation', ['reservation_id', 'member_id', 'status']],
        ['member', ['member_id', 'ci_hash', 'status']],
        ['auth_session', ['session_id', 'member_id']],
        ['risk_score', ['subject_type!', 'subject_hash!', 'final_score', 'model_version']],
        ['risk_score_history', ['history_id', 'subject_hash', 'final_score']],
      ]],
      [820, [
        ['suspicious_case', ['case_id', 'subject_type', 'subject_hash', 'trigger_type', 'status', 'assignee_id']],
        ['case_marker', ['marker_id', 'case_id', 'session_id', 'rule_code!', 'severity']],
        ['case_session', ['case_id', 'session_id', 'member_id']],
        ['admin_action', ['action_id', 'admin_id', 'action_type']],
        ['model_run', ['model_version', 'algorithm', 'is_active']],
      ]],
      [1210, [
        ['behavior_log', ['member_id', 'session_id', 'event_type', 'elapsed_ms', 'expire_at']],
        ['replay_session', ['session_id', 'member_id', 'legal_hold', 'expire_at']],
        ['replay_event', ['session_id', 'seq', 'type']],
        ['evidence_snapshot', ['case_id', 'session_id', 'sha256']],
        ['model_score', ['member_id', 'model_version', 'score']],
      ]],
    ],
    links: [
      ['saga_instance', 'reservation_id', 'reservation', -10], ['reservation_history', 'reservation_id', 'reservation', 0],
      ['reservation', 'member_id', 'member', 0], ['auth_session', 'member_id', 'member', 8],
      ['risk_score', 'model_version', 'model_run', 0, C.vio],
      ['case_marker', 'case_id', 'suspicious_case', 0], ['case_session', 'case_id', 'suspicious_case', 8], ['case_marker', 'session_id', 'auth_session', 8],
      ['case_session', 'session_id', 'auth_session', -4],
      ['replay_event', 'session_id', 'replay_session', 0, C.go], ['evidence_snapshot', 'case_id', 'suspicious_case', -14, C.go], ['model_score', 'model_version', 'model_run', -6, C.vio],
    ],
  });
  FIGS.push(slide('erd-trust', 'ERD 상세 ② — 이벤트 신뢰성 · 위험 점수 · 녹화',
    '이벤트는 상태 변경과 같은 트랜잭션의 outbox에 쓰고, 소비는 processed_event PK로 한 번만. 의심 케이스는 녹화 세션과 묶어 되돌려 본다',
    b + txt(1560, 136, '점선 상자 = MongoDB (논리 참조, DB 제약 없음) · 초록 선 = MongoDB → Oracle 참조', { size: 13, fill: C.mut, anchor: 'end' }),
    '출처: docs/erd/jejari-erd.html 최종 스키마 · 절차는 docs/concurrency.md §11(outbox) · §12(inbox) · §13(MongoDB 보관)',
    '이벤트 신뢰성, 위험 점수, 의심 케이스와 녹화 테이블의 관계'));
}

// ═════════════════════════════════════════ 6. 예매 한 번의 흐름 (시퀀스)
{
  let b = '';
  const L = [['사용자 화면', 120, 'Client'], ['앱', 420, 'App'], ['Redis', 720, 'Redis'], ['Oracle', 1010, 'Oracle'], ['PG', 1250, 'Ext'], ['Kafka · 소비자', 1470, 'Kafka']];
  const X = Object.fromEntries(L.map(([n, x]) => [n, x]));
  L.forEach(([n, x, st]) => {
    const [s, f] = STORE[st];
    b += `<rect x="${x - 85}" y="118" width="170" height="40" rx="4" fill="${f}" stroke="${s}" stroke-width="1.6"/>` + txt(x, 144, n, { size: 17, weight: 900, anchor: 'middle' });
    b += `<line x1="${x}" y1="158" x2="${x}" y2="862" stroke="${s}" stroke-width="1.5" stroke-dasharray="4 5" opacity="0.6"/>`;
  });
  let y = 180;
  const phase = (n, t) => { b += `<rect x="20" y="${y - 16}" width="1560" height="24" rx="6" fill="${C.line2}"/>` + txt(32, y + 1, `${n}  ${t}`, { size: 15, weight: 900, fill: C.ink }); y += 32; };
  const msg = (from, to, s, o = {}) => {
    const x1 = X[from], x2 = X[to];
    if (x1 === x2) { // 자기 자신
      b += `<polyline points="${x1},${y - 8} ${x1 + 40},${y - 8} ${x1 + 40},${y + 6} ${x1 + 4},${y + 6}" fill="none" stroke="${o.color || C.ink}" stroke-width="2" marker-end="url(#${markerId(o.color || C.ink)})"/>`;
      b += label(x1 + 45, y + 3, s, { size: 14.5, color: o.color || C.ink, anchor: 'start' });
    } else {
      const dir = x2 > x1 ? 1 : -1;
      b += `<line x1="${x1}" y1="${y}" x2="${x2 - dir * 4}" y2="${y}" stroke="${o.color || C.ink}" stroke-width="2"${o.dash ? ' stroke-dasharray="6 4"' : ''} marker-end="url(#${markerId(o.color || C.ink)})"/>`;
      const lx = o.lx ?? Math.min(x1, x2) + 10;
      b += label(lx - 5, y - 10, s, { size: 14.5, color: o.color || C.ink, anchor: 'start' });
      if (o.under) b += label(lx - 5, y + 19, o.under, { size: 14.5, color: o.color || C.ink, anchor: 'start' });
    }
    y += o.step || (o.under ? 48 : 30);
  };
  phase('①', '대기열 — 몰려도 순서대로, 위험 점수만큼 뒤로');
  msg('사용자 화면', '앱', 'POST /queue/{운행} 줄 서기');
  msg('앱', 'Redis', `enter.lua: ZADD 점수 = Redis 시각 + 위험 점수 × ${pol('risk.penalty_ms_per_point') / 1000}초 (중복·같은 명의 거절)`, { lx: 430 });
  msg('앱', '앱', `입장 스케줄러 1초마다: ZPOPMIN ${pol('queue.admit_per_sec')}명 → 입장 토큰 ${pol('queue.pass_ttl_sec') / 60}분`, {});
  msg('앱', '사용자 화면', '번호표·순번 → 차례가 되면 좌석 화면 (토큰 없으면 좌석 API 403)', { dash: true });
  phase('②', '좌석 선점 — Redis에서 1차로 거르고, Oracle이 최종 판정');
  msg('사용자 화면', '앱', 'POST 좌석 선점 (입장 토큰 + 멱등 키)');
  msg('앱', 'Redis', 'limit_incr.lua 매수 한도 1차 (열차당·하루·명절) → hold.lua 좌석 키 전부 아니면 전무', { lx: 430 });
  b += label(735, y - 6, '여기서 진 요청은 DB에 가지 않음 (DB 쓰기 0건)', { size: 13.5, color: C.stop, anchor: 'start', bg: C.stopT }); y += 24;
  msg('앱', 'Oracle', '한 트랜잭션: reservation HOLD · seat_inventory INSERT (PK 최종) · reservation_seat', { lx: 430, under: 'purchase_counter 조건부 UPDATE · outbox SEAT_HELD → COMMIT' });
  msg('앱', '사용자 화면', `선점 성공 · 결제 마감 ${pol('reservation.pay_deadline_min')}분 (실패하면 Redis 키·한도 되돌림)`, { dash: true });
  phase('③', '결제 — 돈이 나가기 전에 위험 점수로 한 번 더');
  msg('사용자 화면', '앱', 'POST 결제 (멱등 키)');
  msg('앱', 'Redis', '위험 점수 ≥ 80이면 결제 차단(본인 재확인 1회) · 캡챠를 켰으면 대상에게 Turnstile', { lx: 430 });
  msg('앱', 'Oracle', 'HOLD → PAYMENT_PENDING · payment REQUESTED · outbox PAYMENT_STARTED → COMMIT', { lx: 430 });
  msg('앱', 'PG', '승인 요청 (응답 한도 3초, 넘으면 "결과 모름" → 60초마다 다시 조회)', { lx: 430 });
  msg('PG', '앱', '승인', { dash: true, lx: 1080 });
  phase('④', '확정 — 같은 트랜잭션에 이벤트까지, 후속 일은 Kafka로');
  msg('앱', 'Oracle', '한 트랜잭션: seat_inventory SOLD · payment APPROVED · reservation CONFIRMED · outbox → COMMIT', { lx: 430 });
  msg('앱', 'Redis', 'sold.lua: 좌석 키 → SOLD:R (출발 시각까지)', { lx: 430 });
  msg('앱', '사용자 화면', '예매 완료 (승차권)', { dash: true });
  msg('Oracle', 'Kafka · 소비자', '릴레이 0.2초마다 outbox 16샤드를 seq 순서로 발행 (키 = reservation_id)', { lx: 760 });
  b += txt(1560, y - 4, '알림 · 위험 신호 · 좌석 정리 소비 (Inbox로 같은 이벤트 한 번만)', { size: 14.5, weight: 700, anchor: 'end' }); y += 10;
  if (y > 875) throw new Error('시퀀스가 넘침 ' + y);
  FIGS.push(slide('booking-seq', '예매 한 번의 흐름 — 줄 서기부터 확정까지',
    '느린 것보다 무서운 것은 같은 좌석이 두 번 팔리는 것. 판정은 항상 Oracle, Redis는 DB 앞에서 진 요청을 돌려보내는 문지기',
    b, `출처: docs/concurrency.md §1(멱등) §2(선점) §4(결제 시작) §5(결과 처리) §11(outbox) · 값은 app_policy 예시 행 (마감 ${pol('reservation.pay_deadline_min')}분 등)`,
    '대기열 진입부터 좌석 선점, 결제, 확정, 이벤트 발행까지 앱·Redis·Oracle·PG·Kafka 사이의 순서'));
}

// ═════════════════════════════════════════ 7. 예약 상태 전이
{
  let b = '';
  const S = { HOLD: [300, 330], PAYMENT_PENDING: [760, 330], CONFIRMED: [1220, 330], EXPIRED: [760, 620], CANCELED: [1220, 620] };
  const fillOf = { HOLD: [C.sign, C.signT], PAYMENT_PENDING: [C.blue, C.blueT], CONFIRMED: [C.go, C.goT], EXPIRED: [C.gray, C.grayT], CANCELED: [C.stop, C.stopT] };
  const sub = { HOLD: '좌석 선점, 마감 10분', PAYMENT_PENDING: 'PG 승인 기다림', CONFIRMED: '확정 (좌석 SOLD)', EXPIRED: '해제 (돈 안 오감)', CANCELED: '취소 (확정 후면 환불)' };
  b += `<circle cx="100" cy="330" r="14" fill="${C.ink}"/>`;
  b += arrow([[114, 330], [200, 330]], { label: '좌석 선점 §2', at: [157, 330], dy: -14 });
  const node = (k) => {
    const [x, y] = S[k], [s, f] = fillOf[k];
    b += `<rect x="${x - 100}" y="${y - 44}" width="200" height="88" rx="10" fill="${f}" stroke="${s}" stroke-width="2.2"/>` + txt(x, y - 4, k, { size: 18, weight: 900, anchor: 'middle', family: "'JetBrains Mono',monospace" }) + txt(x, y + 22, sub[k], { size: 14, fill: C.mut, anchor: 'middle', weight: 700 });
  };
  // 간선
  b += arrow([[400, 330], [660, 330]], { label: ['결제 시작 §4', '(위험 점수 통과)'], at: [530, 330], dy: -24 });
  b += arrow([[860, 330], [1120, 330]], { label: ['PG 승인 §5.1', '좌석 SOLD · outbox'], at: [990, 330], dy: -24, color: C.go });
  b += arrow([[300, 374], [300, 620], [660, 620]], { label: ['마감 지남 §6.1 (스캐너 1초)', '남이 재선점 §3'], at: [470, 620], dy: -26, color: C.mut });
  b += arrow([[760, 374], [760, 576]], { label: ['결제 실패 §5.2'], at: [760, 480], color: C.mut, anchor: 'start', dy: 0 });
  b += arrow([[250, 374], [250, 720], [1220, 720], [1220, 664]], { label: ['결제 전 사용자 취소 §7.4 · 결제 단계 차단 §7.5 · 캡챠 2분 초과(켰을 때)'], at: [735, 720], dy: 24, color: C.stop });
  b += arrow([[1220, 374], [1220, 576]], { label: ['확정 후 취소 §8', '위약금 · 환불 · 대기자 먼저'], at: [1232, 470], color: C.stop, anchor: 'start', dy: 0 });
  // 결과 모름 루프
  b += `<path d="M 720 286 C 700 210, 820 210, 800 286" fill="none" stroke="${C.blue}" stroke-width="2" stroke-dasharray="6 4" marker-end="url(#${markerId(C.blue)})"/>`;
  b += label(760, 206, ['PG 결과 모름: 자동 만료 없음,', '60초마다 다시 조회 · 좌석 지킴 §6.2'], { size: 13.5, color: C.blue });
  Object.keys(S).forEach(node);
  // 오른쪽 설명: 모든 전이가 지키는 규칙
  b += box(1360, 150, 210, 300, { title: '모든 전이의 규칙', lines: ['WHERE status = :from', '1행일 때만 진행 (§0.3)', '', '같은 트랜잭션에', 'reservation_history', 'outbox 이벤트', 'version + 1', '', '되돌아가는 전이 없음'], size: 14, color: C.ink, fill: C.card });
  b += box(40, 770, 1530, 76, { title: '좌석 키(Redis)도 같이 움직인다', lines: ['선점 R → 확정 SOLD:R (출발까지) · 해제·취소 REOFFER:R (대기자에게 먼저, 없으면 풀림) · 마감 + 10초 유예 동안 일반 사용자는 못 잡음 (§0.2) · 늦게 온 승인은 전액 환불 (§7.3)'], size: 14.5, color: C.line, fill: C.card, titleSize: 16, gap: 2, top: 6 });
  FIGS.push(slide('state', '예약 상태 — 다섯 개, 앞으로만 간다',
    '상태를 바꾸는 SQL은 모두 "지금 상태"를 WHERE에 넣는다. 동시에 온 만료·결제·취소 중 하나만 1행을 얻고 나머지는 0행이라 아무것도 하지 않는다',
    b, '출처: DDL ck_reservation_status · docs/concurrency.md §0.3 §3 §4 §5 §6 §7 §8 · reservation.pay_deadline_min = ' + pol('reservation.pay_deadline_min') + ' · hold_release_grace_sec = ' + pol('reservation.hold_release_grace_sec'),
    '예약 상태 HOLD, PAYMENT_PENDING, CONFIRMED, EXPIRED, CANCELED 사이의 전이와 각 전이를 일으키는 절차'));
}

// ═════════════════════════════════════════ 8. 이벤트 흐름 (outbox → Kafka → 소비)
{
  let b = '';
  b += box(40, 140, 300, 200, { title: '상태를 바꾸는 트랜잭션', store: 'Oracle', lines: ['① reservation UPDATE', '② outbox_event INSERT', '   (같은 트랜잭션, ① 뒤)', '③ COMMIT', '→ 둘 다 되거나 둘 다 안 됨'], size: 15 });
  b += box(40, 370, 300, 170, { title: 'outbox 릴레이', store: 'App', lines: ['0.2초마다 · 샤드 16개', '샤드 = ORA_HASH(예약 ID)', '리스(Redis)를 잡은 샤드만', 'seq 순서로 1건씩 발행', '실패하면 그 샤드만 멈춤'], size: 14.5 });
  b += arrow([[190, 340], [190, 370]], {});
  b += label(198, 362, 'PENDING을 rowid로 N개만 잠금', { size: 12.5, anchor: 'start' });
  // Kafka topics
  b += box(420, 140, 330, 640, { title: 'Kafka (브로커 1대)', store: 'Kafka', lines: [] });
  const topics = [['jejari.reservation', '파티션 12 · 키 = reservation_id', 'SEAT_HELD · PAYMENT_STARTED · CONFIRMED · EXPIRED · CANCELED · REFUND_COMPLETED'], ['jejari.waitlist', '파티션 6 · 키 = waitlist_id', 'WAITLIST_OFFERED · WAITLIST_SKIPPED'], ['jejari.behavior', '파티션 12', '요청마다 행동 로그'], ['jejari.replay', '파티션 6', '화면 녹화 이벤트'], ['<토픽>.DLT', '격리 보관함 · 30일', '형식 깨짐 · 재시도 소진']];
  const TY = [], TH = [124, 100, 100, 100, 92];
  let ty0 = 190;
  topics.forEach(([n, p, e], i) => {
    const y = ty0; TY.push(y); ty0 += TH[i] + 14;
    b += `<rect x="440" y="${y}" width="290" height="${TH[i]}" rx="4" fill="${i === 4 ? C.stopT : C.card}" stroke="${i === 4 ? C.stop : C.ink}" stroke-width="1.5"/>`;
    b += txt(454, y + 26, n, { size: 16, weight: 900, family: "'JetBrains Mono',monospace" }) + txt(454, y + 50, p, { size: 13.5, fill: C.mut, weight: 700 });
    const words = e.split(' · '); const lines = []; let cur = '';
    for (const w of words) { const nx = cur ? cur + ' · ' + w : w; if (textW(nx, 12.5) > 262) { lines.push(cur); cur = w; } else cur = nx; }
    lines.push(cur);
    b += txt(454, y + 72, lines, { size: 12.5, fill: C.ink, lh: 16 });
  });
  b += arrow([[340, 455], [385, 455], [385, TY[0] + 50], [440, TY[0] + 50]], {});
  b += arrow([[385, TY[1] + 50], [440, TY[1] + 50]], {});
  b += label(352, 300, ['멱등 프로듀서', 'acks=all'], { size: 13 });
  b += box(40, 580, 300, 200, { title: '행동 로그 발행 (요청마다)', store: 'App', lines: ['요청 스레드는 기다리지 않음', '메모리 큐 5만 → 보내기 스레드', 'Kafka 실패 → 5초 회로 열림', '넘치면 디스크 버퍼 → 나중에', '돈과 무관 → outbox 안 씀'], size: 14.5 });
  b += arrow([[340, 640], [400, 640], [400, TY[2] + 50], [440, TY[2] + 50]], {});
  // 소비자
  const cons = [
    ['seat-release', '좌석 정리', 'Redis 좌석 키·한도 복구, 빈 좌석을 대기자에게 먼저 제안 (§9)', 210],
    ['notification', '알림', '예매·만료·환불 알림 → 발송 (실패 1초×3번 → DLT)', 330],
    ['risk-signal', '위험 신호', '확정·취소를 위험 점수 재계산 대상으로', 450],
    ['behavior-sink', '행동 로그 적재', 'MongoDB behavior_log (묶음, 초당 2만~2.8만 건)', 570],
    ['replay-sink', '녹화 적재', 'MongoDB replay_session · replay_event', 690],
  ];
  cons.forEach(([g, n, d, y]) => {
    b += `<rect x="830" y="${y - 40}" width="420" height="92" rx="4" fill="${C.card}" stroke="${C.blue}" stroke-width="1.6"/>`;
    b += txt(846, y - 12, n, { size: 17, weight: 900 }) + txt(1236, y - 12, g, { size: 13, weight: 800, fill: C.blue, anchor: 'end', family: "'JetBrains Mono',monospace" });
    const lines = []; let cur = '';
    for (const w of d.split(' ')) { const nx = cur ? cur + ' ' + w : w; if (textW(nx, 14) > 388) { lines.push(cur); cur = w; } else cur = nx; }
    lines.push(cur);
    b += txt(846, y + 14, lines, { size: 14, fill: C.mut, lh: 19 });
  });
  b += arrow([[730, TY[0] + 50], [830, 212]], {}) + arrow([[730, TY[0] + 50], [830, 330]], {}) + arrow([[730, TY[0] + 50], [830, 450]], {});
  b += arrow([[730, TY[2] + 50], [830, 570]], {}) + arrow([[730, TY[3] + 50], [830, 690]], {});
  // Inbox / 규칙
  b += box(1290, 150, 280, 300, { title: 'Inbox — 한 번만 처리', store: 'Oracle', lines: ['한 트랜잭션:', ' processed_event INSERT', ' (그룹, event_id) PK', ' 중복이면 건너뜀', ' → 업무 처리 → COMMIT', '그다음 오프셋 커밋', '', `보관 ${pol('inbox.retention_days')}일 > Kafka 7일`], size: 14.5 });
  b += box(1290, 480, 280, 300, { title: '실패를 다루는 법', store: 'Ext', lines: ['다시 해도 안 될 것', ' → DLT로 옮기고 다음 메시지', '기다리면 나을 것 (DB 장애)', ' → 5초마다 무한 재시도', 'DLT 옮기기도 실패하면', ' → 오프셋 커밋 안 하고 멈춤', '', '버리는 경로가 없다'], size: 14.5 });
  b += arrow([[1250, 330], [1290, 300]], {});
  FIGS.push(slide('events', '이벤트 흐름 — 잃지 않고, 두 번 하지 않고, 순서는 지킨다',
    '최소 한 번 보내고(outbox · acks=all) 받는 쪽에서 중복을 거른다(inbox). 같은 예약의 이벤트는 같은 파티션·같은 샤드라 순서가 뒤집히지 않는다',
    b, `출처: docs/concurrency.md §11(outbox·릴레이) §12(inbox·DLQ) · EventType.java · create-topics.sh · 정책: shard_count ${pol('outbox.shard_count')}, relay_batch ${pol('outbox.relay_batch')}, max_retry ${pol('outbox.max_retry')}`,
    'outbox 릴레이가 Kafka 토픽으로 발행하고 다섯 소비 그룹이 inbox로 중복 없이 처리하는 흐름'));
}

// ═════════════════════════════════════════ 9. 좌석 선점 2단 판정 + 락 비교 측정
{
  let b = '';
  // 왼쪽: 깔때기
  b += txt(40, 150, '같은 좌석 1개에 100명이 동시에 (통합 테스트 T1)', { size: 19, weight: 900 });
  for (let i = 0; i < 100; i++) {
    const cx = 60 + (i % 20) * 22, cy = 180 + Math.floor(i / 20) * 22;
    b += `<circle cx="${cx}" cy="${cy}" r="7" fill="${i === 37 ? C.stop : C.gray}"/>`;
  }
  b += arrow([[275, 290], [275, 330]], {});
  b += box(60, 330, 430, 120, { title: 'Redis hold.lua — 1차', store: 'Redis', lines: ['좌석 키를 SET (없을 때만, 값 = 예약 ID)', '99명 즉시 거절 → DB에 안 감', '한도 1차(limit_incr.lua)도 여기서'], size: 15 });
  b += label(505, 372, '99명 거절', { size: 15, color: C.stop, anchor: 'start', bg: C.stopT });
  b += arrow([[275, 450], [275, 490]], { label: '1명', at: [290, 478], anchor: 'start', dy: 0, color: C.go });
  b += box(60, 490, 430, 150, { title: 'Oracle 트랜잭션 — 최종', store: 'Oracle', lines: ['seat_inventory INSERT', 'PK (run_id, seat_id, segment_no)', 'Redis가 틀려도(재시작·키 유실) PK가', '두 번째 INSERT를 거절 → 롤백·보상'], size: 15 });
  b += arrow([[275, 640], [275, 680]], {});
  b += `<rect x="60" y="680" width="430" height="70" rx="4" fill="${C.goT}" stroke="${C.go}" stroke-width="2"/>` + txt(275, 724, '성공 1 · 중복 예약 0', { size: 24, weight: 900, anchor: 'middle', fill: C.go });
  b += txt(60, 790, ['시나리오 53개(§16)를 통합 테스트와 맞춤', '같은 좌석 동시 선점 · 만료와 취소 동시 · 재선점 교차 ·', 'Redis 재시작 · 커밋 직후 앱 종료 · 늦은 승인 …'], { size: 14, fill: C.mut, lh: 20 });
  // 오른쪽: 측정 (DB 왕복, small multiples)
  const rows = [
    ['같은 좌석 1개 · 100명', [['A 비관적 락', 101, 893], ['B 낙관적 락', 108, 2248], ['C Redis 1차 + PK', 1, 2044]]],
    ['좌석 20개 · 300명', [['A 비관적 락', 320, 2120], ['B 낙관적 락', 333, 2565], ['C Redis 1차 + PK', 20, 3015]]],
    ['좌석 500개 · 500명 (경쟁 적음)', [['A 비관적 락', 819, 1553], ['B 낙관적 락', 829, 2128], ['C Redis 1차 + PK', 319, 2598]]],
  ];
  b += txt(600, 150, 'DB 왕복 횟수 — 락 방식 3가지, 같은 조건 10회 중앙값 (k6 · HTTP)', { size: 19, weight: 900 });
  b += txt(600, 176, '처리량(TPS)은 B와 C가 통계적으로 차이 없음 → "더 빠르다"가 아니라 "DB를 덜 부른다"로 골랐다', { size: 15, fill: C.mut });
  const X0 = 830, W = 520;
  rows.forEach(([name, bars], ri) => {
    const y0 = 214 + ri * 205;
    const max = Math.max(...bars.map((x) => x[1]));
    b += txt(600, y0 + 18, name, { size: 16, weight: 900 });
    bars.forEach(([n, v, tps], i) => {
      const y = y0 + 34 + i * 50, w = Math.max(4, (v / max) * W);
      const isC = n.startsWith('C');
      b += txt(X0 - 14, y + 23, n, { size: 15, weight: isC ? 900 : 600, anchor: 'end', fill: C.ink });
      b += `<rect x="${X0}" y="${y + 6}" width="${w}" height="26" rx="4" fill="${isC ? C.stop : C.gray}"/>`;
      b += txt(X0 + w + 10, y + 25, `${v.toLocaleString()}회`, { size: 16, weight: 900, fill: C.ink });
      b += txt(1570, y + 25, `TPS ${tps.toLocaleString()}`, { size: 13.5, fill: C.mut, anchor: 'end' });
    });
    b += `<line x1="${X0}" y1="${y0 + 36}" x2="${X0}" y2="${y0 + 186}" stroke="${C.ink}" stroke-width="1.5"/>`;
  });
  FIGS.push(slide('seat-hold', '좌석 선점 — 두 단계 판정, DB를 지키는 쪽을 골랐다',
    'Redis가 진 요청을 DB 앞에서 돌려보내고, 이긴 요청만 Oracle PK로 최종 판정. 경쟁이 심할수록 DB 왕복 차이가 커진다 (108회 → 1회)',
    b, '출처: docs/강동균/features/락비교-k6-재측정.md "재측정 2" (CPU 묶음 분리, 10회 중앙값, 순위합 검정 p 0.57) · 통합 테스트 T1 · docs/concurrency.md §2 §16 §17.1',
    '100명 중 Redis가 99명을 거르고 Oracle PK가 최종 판정하며, 락 방식 비교에서 DB 왕복이 C안에서 가장 적다'));
}

// ═════════════════════════════════════════ 10. 봇·매크로 대응 파이프라인
{
  let b = '';
  // 세 층
  b += box(40, 140, 470, 330, { title: '① 막는 층 — 매크로가 있어도 이득이 없게', color: C.ink, fill: C.card });
  b += txt(60, 205, ['· 입장 토큰 없으면 좌석 API 403 (줄 건너뛰기 불가)', '· 순번은 Redis 시각 — 앱 서버 시계와 무관', '· 본인인증 CI로 계정 여러 개도 한 사람', '· 매수 한도: CI 기준 열차당·하루·명절 합산', '· 가입·로그인·조회 시도 제한 (IP당)', '· 사람 손보다 빠른 단계(1초 미만) 즉시 차단', '· 결제 직전 캡챠 (켰을 때: 점수 30↑·가입 7일)', '· 결제 단계 위험 점수 ≥ 80 차단 · 본인 재확인 1회'], { size: 15, lh: 31 });
  b += box(540, 140, 560, 330, { title: '② 잡는 층 — 행동으로 위험 점수', color: C.stop, fill: C.card });
  const flow = [['요청마다 행동 로그', 'App'], ['Kafka behavior', 'Kafka'], ['MongoDB 적재', 'MongoDB'], ['규칙 엔진 1분 배치', 'App'], ['risk_score (Oracle)', 'Oracle'], ['Redis 점수 캐시', 'Redis']];
  flow.forEach(([n, st], i) => {
    const x = 560 + (i % 3) * 180, y = 196 + Math.floor(i / 3) * 96;
    const [s, f] = STORE[st];
    b += `<rect x="${x}" y="${y}" width="160" height="56" rx="4" fill="${f}" stroke="${s}" stroke-width="1.6"/>` + txt(x + 80, y + 34, n, { size: 14.5, weight: 800, anchor: 'middle' });
    if (i % 3 < 2) b += arrow([[x + 160, y + 28], [x + 180, y + 28]], {});
  });
  b += arrow([[1000, 252], [1000, 274], [640, 274], [640, 292]], {});
  b += txt(560, 394, ['규칙 15개 — 케이스를 여는 8개:', 'FAST_CLICK · SAME_SEAT_RETRY · CANCEL_AFTER_PAY · MULTI_ACCOUNT_SYNC', 'REGULAR_INTERVAL · LINEAR_MOUSE · INHUMAN_STEP · HEADLESS_HOLD', '+ 점수만 더하는 7개 (취소 비율·조회 없이 대기열 등)'], { size: 12.5, lh: 18.5, fill: C.ink });
  b += box(1130, 140, 440, 330, { title: '③ 돕는 층 — 모델 보조 의견', color: C.vio, fill: C.card });
  b += txt(1150, 205, ['· Python: 부스팅 + Isolation Forest + GRU', '· 매시 17분 최근 로그 채점 → model_score', '· 일요일 03:20 재학습 → 꺼진 후보로만', '· 관리자 화면에 "가능성 + 근거 3개"', '· 스스로 막지 않음 (사람 오탐 4/27)'], { size: 15, lh: 31 });
  // 점수가 쌓이면
  b += box(40, 500, 1530, 150, { title: '점수가 쌓이면 — 막지 않고 미루고, 확실하면 관리자가 판정', color: C.sign, fill: C.signT });
  const effects = [['대기열', `1점 = ${pol('risk.penalty_ms_per_point') / 1000}초 뒤로`, '80점이면 80초'], ['취소표 대기', `1점 = ${pol('waitlist.penalty_ms_per_point') / 60000}분 뒤로`, '80점이면 4시간'], ['결제 단계', '≥ 80 차단', '본인 재확인 1회'], ['의심 케이스', '마커 규칙 적중', '타임라인 + 녹화 재생'], ['표 회수', '수상한 시간대 결제', '전액 환불 · 대기자 먼저']];
  effects.forEach(([a, c, d], i) => {
    const x = 60 + i * 302;
    b += txt(x, 580, a, { size: 18, weight: 900 }) + txt(x, 606, c, { size: 15, weight: 700, fill: C.ink }) + txt(x, 630, d, { size: 14, fill: C.mut });
  });
  // 대회 결과
  b += box(40, 680, 1530, 170, { title: '블라인드 봇 대회로 잰 결과 (2차, 11-24 · 사람 5명 · 27계정 · 30회 예매)', color: C.ink, fill: C.card });
  const res = [['규칙 · 사람 오탐', '0 / 27', '95% 구간 0 ~ 12.5%'], ['규칙 · botb (브라우저 봇)', '6 / 6', '1차 0/12 → 보강 후'], ['규칙 · botc (사람 흉내)', '0 / 6', '규칙을 피함'], ['모델 · 봇', '12 / 12', 'botc까지 잡음'], ['모델 · 사람 오탐', '4 / 27', '→ 보조 의견만']];
  res.forEach(([a, v, d], i) => {
    const x = 60 + i * 302;
    b += txt(x, 760, a, { size: 15, weight: 700, fill: C.mut }) + txt(x, 800, v, { size: 30, weight: 900, fill: i === 2 || i === 4 ? C.stop : C.ink }) + txt(x, 830, d, { size: 14, fill: C.mut });
  });
  FIGS.push(slide('bots', '봇·매크로 — 막고, 잡고, 돕는 세 층',
    '규칙과 모델은 서로 다른 봇을 잡았다. 오탐을 실제 사람으로 재서, 규칙은 미루기·차단에 쓰고 모델은 관리자 보조 의견으로만 쓴다',
    b, '출처: RiskRule.java · docs/concurrency.md §7.5 · tools/ml/README.md · docs/강동균/features/2차-대회-결과-분석.md · 산출물.html "Wilson 95% 구간"',
    '막는 층, 행동 로그로 위험 점수를 매기는 잡는 층, 모델 보조 의견 층과 2차 봇 대회 결과'));
}

// ═════════════════════════════════════════ 11. 운영 — 장애를 어떻게 알고 버티나
{
  let b = '';
  const cards = [
    ['Redis가 죽으면', 'Redis', ['좌석·대기열 API는 503으로 바로 실패', '(틀리게 파는 대신 멈춘다)', '복구 뒤 결제 기한을 장애 시간만큼', '돌려줌 · 한도는 DB 값으로 다시 채움']],
    ['Kafka가 죽으면', 'Kafka', ['예매는 계속 (outbox에 쌓임)', '살아나면 릴레이가 순서대로 이어 보냄', '행동 로그는 디스크 버퍼 → 나중에', '버림 0건']],
    ['PG가 느리거나 모르면', 'Ext', ['승인 응답 3초 한도 (스레드 보호)', '"모름"이면 자동 만료하지 않고', '60초마다 다시 조회 · 좌석 지킴', '30분 넘으면 관리자 확인']],
    ['MongoDB가 멈추면', 'MongoDB', ['적재 소비자가 5초마다 다시 시도', '그동안 밀림이 관제 화면에 보임', '30초 정지 시험: 손실 0', '(깨진 메시지만 격리 보관)']],
  ];
  cards.forEach(([t, st, ls], i) => {
    const x = 40 + i * 386;
    b += box(x, 140, 366, 230, { title: t, store: st, lines: ls, size: 17, titleSize: 21, lh: 30 });
  });
  b += box(40, 400, 760, 450, { title: '감시 — 사람이 보기 전에 경보가 먼저', store: 'Ops', lines: [] });
  b += txt(60, 470, ['· 정합성 점검 매시 41분, 10항목:', '\u00a0\u00a0\u00a0결제했는데 표 없음 · 표 있는데 결제 없음', '\u00a0\u00a0\u00a0좌석과 예약 상태 어긋남 · 안 풀린 선점', '\u00a0\u00a0\u00a0발행 안 된 이벤트 · 알림·행동 로그 빠짐 …', '\u00a0\u00a0\u00a0→ Pushgateway → Grafana 경보 → Discord', '· 트래픽 관제(A-10): 데이터 놓침·밀림, 소비 지연, 5xx 비율', '· 자동 배포 상태도 경보 (BLOCKED · CI 대기 · 타이머 멈춤)', '· 장애 주입 시험: 5xx 6.2% 빨강 → 복구 초록 (발표 캡처)'], { size: 17, lh: 39 });
  b += box(830, 400, 740, 450, { title: '공용 서버에서 잰 숫자 (11-26, VM 1대 · 앱 1대)', color: C.ink, fill: C.card });
  const nums = [['200 / 200', '200명이 20초 안에 예매 · 멈춘 사람 0'], ['0.55 → 0.32초', '좌석 선점 p95 (개선 전 → 후)'], ['600명 · 554건/초', 'p95 0.61초 · 5xx 0% (서버 안 k6)'], ['800명', 'p95 1.03초로 느려질 뿐 5xx 0'], ['65,109 = 65,109', '행동 로그 보냄 = 쌓임 · 버림 0'], ['10항목 OK', '시험 뒤 정합성 점검']];
  nums.forEach(([v, d], i) => {
    const x = 850 + (i % 2) * 360, y = 490 + Math.floor(i / 2) * 128;
    b += txt(x, y, v, { size: 34, weight: 900, fill: C.ink }) + txt(x, y + 34, d, { size: 16, fill: C.mut });
  });
  FIGS.push(slide('ops', '장애를 버티는 법 — 멈추더라도 틀리지 않게',
    '저장소마다 "죽으면 무엇이 멈추고 무엇이 남는지"를 정해 두고, 어긋남은 매시간 점검해 경보로 먼저 안다',
    b, '출처: docs/concurrency.md §6.2 §6.3 §12.1 · docs/강동균/features/Redis-단일-장애점.md · 데이터-유실-점검.md · 공용서버-부하시험-결과.md',
    '저장소별 장애 때의 동작, 정합성 감시와 경보, 공용 서버 부하 시험 수치'));
}

// ───────────────────────────────────────── HTML
const page = `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>제자리 발표 도식</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Noto+Serif+KR:wght@400;500;600;700;800;900&family=Gowun+Batang:wght@400;700&family=Nanum+Brush+Script&family=JetBrains+Mono:wght@500;700;800&display=swap" rel="stylesheet">
<style>
:root{--bg:#E6DFD5;--fg:#2B2521;--mut:#5F5750}
[hidden]{display:none!important}
body{margin:0;background:var(--bg);color:var(--fg);font-family:'Noto Serif KR',serif}
header{max-width:1200px;margin:0 auto;padding:32px 16px 8px}
h1{margin:0 0 6px;font-size:28px}
header p{margin:0;color:var(--mut);line-height:1.6}
nav{display:flex;flex-wrap:wrap;gap:6px;margin:14px 0 0}
nav a{font-size:13.5px;font-weight:700;color:var(--fg);background:#FFFDF8;border:1px solid #D5CBB8;border-radius:999px;padding:4px 12px;text-decoration:none}
main{max-width:1200px;margin:0 auto;padding:8px 16px 48px;display:flex;flex-direction:column;gap:28px}
figure{margin:0}
figure svg{display:block;width:100%;height:auto;border-radius:10px;box-shadow:0 6px 20px rgba(22,36,54,.12)}
figcaption{margin-top:8px;font-size:14px;color:var(--mut)}
figcaption b{color:var(--fg)}
</style></head><body>
<header><h1>제자리 발표 도식</h1>
<p>슬라이드용 그림 ${FIGS.length}장 (16:9). 각 그림은 <code>docs/발표/png/</code>에 3200×1800 PNG로도 있습니다.
값은 ERD 편집기 최종 스키마(v${schemaVer})와 app_policy에서 읽고, 측정 수치는 그림 아래 출처 문서의 값입니다.
다시 만들기: <code>node tools/presentation-diagrams.js</code> → <code>node tools/presentation-png.cjs</code></p>
<nav>${FIGS.map((f, i) => `<a href="#${f.id}">${i + 1}. ${esc(f.title.split(' — ')[0])}</a>`).join('')}</nav></header>
<main>
${FIGS.map((f, i) => `<figure id="${f.id}">${f.svg}<figcaption><b>${i + 1}. ${esc(f.title)}</b> — ${esc(f.claim)} · <code>png/${String(i + 1).padStart(2, '0')}-${f.id}.png</code></figcaption></figure>`).join('\n')}
</main></body></html>`;
fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(path.join(OUT_DIR, '도식.html'), page);
fs.writeFileSync(path.join(OUT_DIR, 'figures.json'), JSON.stringify(FIGS.map((f, i) => ({ n: i + 1, id: f.id, title: f.title, file: `png/${String(i + 1).padStart(2, '0')}-${f.id}.png` })), null, 1));
console.log(`docs/발표/도식.html — 그림 ${FIGS.length}장 (ERD v${schemaVer})`);
