// 빅데이터 시연 영상 자동 촬영 — 관리자 A-14 빅데이터 시연 화면을 시나리오대로 움직이며 녹화한다.
//
//   node loadtest/tools/demo-video.mjs
//
// 시나리오 (LAYOUT=half, 기본, 팀 확정 12-02) — 좌우 반반: 왼쪽 예매 화면(비율 그대로, 위아래 가운데) · 오른쪽 대시보드
//   1) 오른쪽 [▶ 몰림 시작] → 몰려드는 사람 수를 짚음
//   2) 왼쪽에서 직접 예매 (빨간 표시 없음, 왼쪽 아래 자막만). 대기열에서 기다리는 동안 오른쪽 대기열 숫자를 짚음
//   3) 예매가 끝나면 오른쪽 숫자·흐름도·그래프를 하나씩 짚음
// LAYOUT=win — 창 배치: 예매 화면은 왼쪽 크게, 대시보드는 오른쪽 빈 곳에 세로로(숫자만)
//   1) 오른쪽 대시보드 창의 [▶ 몰림 시작] → 몰려드는 사람 수를 짚음
//   2) 왼쪽 예매 화면에서 직접 예매 (빨간 표시 없음, 자막만). 대기열에서 기다리는 동안 오른쪽 대기열 숫자를 짚음
//   3) 예매가 끝나면 대시보드만 크게 → 흐름도·그래프·숫자를 하나씩 짚음
//   4) 끝: 다시 창 배치 (예매 완료 화면 + 숫자)
// LAYOUT=full: 대시보드만 크게 → 예매 화면만 크게 → 대시보드만 크게 → 나눠 보기
//   1) 대시보드만 크게 → [▶ 몰림 시작 N명] → k6가 이 PC에서 N명을 보냄 (이 PC 실행기 demo-agent.js가 켜져 있어야 함)
//   2) 예매 화면만 크게 (실제 크기보다 조금 키움) → 사람이 직접: 열차 찾기 → 예매하기 → 대기열 → 좌석 → 결제 → 완료
//   3) 다시 대시보드만 크게 → 숫자를 하나씩 짚음 (빨간 점이 네모 테두리로 커지며 설명)
//   4) 끝: 나눠 보기 (예매 완료 화면 + 관제를 한 화면에)
// LAYOUT=split: 처음부터 위·아래로 나눠 보고, 예매 뒤 가운데 막대를 내려 관제를 키움 (예전 방식)
//
// 빨간 점 = 마우스(예매 화면에서도). 관제를 짚을 때는 점이 빨간 네모 테두리로 커져 그 부분을 감싸고 설명이 붙는다 (바깥을 어둡게 하지 않음 — 깜박임 없음).
// 예매 화면 설명은 아래쪽 자막으로.
// 녹화 파일: loadtest/results/video/bigdata-<시각>.webm (1920×1080)
//
// 준비 (녹화 전, 화면에 안 나옴): 관리자 로그인 → 이 PC 인증 제한 해제 → k6 계정 N개 준비 → 예매할 새 계정 만들고 로그인
//
// 환경 변수
//   BASE      화면 주소 (기본 http://localhost:5173, 공용 서버는 https://jejari.duckdns.org)
//   USERS     몰리는 사람 수 (기본 300, 상한 300)     SPREAD  도착을 흩뜨리는 초 (기본 20)
//   RUN_ID    운행 (기본 9001)   DATE  그 운행 날짜 (기본 2027-01-07)   FROM·TO  역 ID (기본 서울 3900023 → 부산 3900114)
//   ADMIN_ID·ADMIN_PW  관리자 (없으면 .env의 JEJARI_ADMIN_BOOTSTRAP_ID·_PASSWORD)
//   LAYOUT    half(기본, 좌우 반반) | win(창 배치) | full(예매 크게 → 관제 크게) | split(위·아래 나눠서)
//   HEADLESS=1 창 없이 (기본은 창을 띄워 보여 줌)
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const { chromium } = createRequire(path.join(ROOT, 'loadtest/contest/botc/package.json'))('playwright');

const env = (() => {
  try {
    return Object.fromEntries(fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)
      .filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).replace(/^["']|["']$/g, '')]));
  } catch {
    return {};
  }
})();
const BASE = (process.env.BASE || 'http://localhost:5173').replace(/\/+$/, '');
const USERS = Math.min(300, Number(process.env.USERS || 300));
const SPREAD = Number(process.env.SPREAD ?? 20);
const HUMAN = Number(process.env.HUMAN ?? 0); // 사람 역할 비율 % (실제 사람 녹화 재생)
const RUN_ID = String(process.env.RUN_ID || 9001);
const DATE = process.env.DATE || '2027-01-07';
const FROM = process.env.FROM || '3900023';
const TO = process.env.TO || '3900114';
const ADMIN_ID = process.env.ADMIN_ID || env.JEJARI_ADMIN_BOOTSTRAP_ID;
const ADMIN_PW = process.env.ADMIN_PW || env.JEJARI_ADMIN_BOOTSTRAP_PASSWORD;
const AGENT = 'http://127.0.0.1:8097';
const LAYOUT = ['split', 'full', 'win'].includes(process.env.LAYOUT) ? process.env.LAYOUT : 'half';
// REMOTE_API=1: 화면만 이 PC(vite)에서 띄우고 API는 공용 서버로 넘길 때 — 해제는 이 PC 공인 IP 하나만
const LOCAL = process.env.REMOTE_API !== '1' && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE);
const p2 = (n) => String(n).padStart(2, '0');
const now = new Date();
const TAG = /^[a-z0-9]{1,12}$/.test(process.env.TAG || "") ? process.env.TAG : `bd${p2(now.getMonth() + 1)}${p2(now.getDate())}`; // 사람 역할 촬영은 매번 새 태그 (봇이 걸리면 그 태그 계정이 케이스에 묶임)
const OUT = path.join(ROOT, 'loadtest/results/video');
const W = 1920;
const H = 1080;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toLocaleTimeString('ko-KR', { hour12: false }), ...a);

if (!ADMIN_ID || !ADMIN_PW) throw new Error('관리자 계정이 없어요 (ADMIN_ID·ADMIN_PW 또는 .env의 JEJARI_ADMIN_BOOTSTRAP_*)');
fs.mkdirSync(OUT, { recursive: true });

// ------------------------------------------------------------ 준비 (녹화 안 함)

// 공용 서버(https) 화면에서 이 PC 실행기(127.0.0.1)를 부를 때 Chrome이 묻는 "로컬 네트워크 접근"은 자동 촬영에서 누를 수 없어 끈다 (이 녹화용 브라우저에만)
const browser = await chromium.launch({
  headless: process.env.HEADLESS === '1',
  args: [`--window-size=${W},${H + 140}`, '--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests'],
});
const prep = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const pp = await prep.newPage();
await pp.goto(BASE + '/');

/** 화면 주소에서 fetch (같은 출처라 쿠키가 그대로 저장됨) */
const call = (url, { method = 'GET', body, token } = {}) =>
  pp.evaluate(async ([url, method, body, token]) => {
    const r = await fetch(url, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const j = await r.json().catch(() => ({}));
    return { status: r.status, j };
  }, [url, method, body ?? null, token ?? null]);

log('관리자 로그인');
const al = await call('/api/v1/admin/auth/login', { method: 'POST', body: { loginId: ADMIN_ID, password: ADMIN_PW } });
if (!al.j.accessToken) throw new Error(`관리자 로그인 실패 (${al.status} ${al.j.code || ''})`);
const adminToken = al.j.accessToken;

log('이 PC 인증 제한 해제 (3시간)');
for (const ip of LOCAL ? [null, '127.0.0.1', '0:0:0:0:0:0:0:1'] : [null]) {
  const r = await call('/api/v1/admin/auth-relax', {
    method: 'POST', token: adminToken,
    body: { ip, hours: 3, reason: `빅데이터 시연 영상 촬영 ${USERS}명 운행 ${RUN_ID}`, signupPerHour: 5000, loginPerMin: 3000 },
  });
  if (r.status !== 200) throw new Error(`해제 실패 ${r.status} ${r.j.message || ''}`);
}
await sleep(2000); // 인증 정책 1초 캐시

const agentOk = await pp.evaluate(async (a) => fetch(a + '/status').then((r) => r.ok).catch(() => false), AGENT);
if (!agentOk) throw new Error('이 PC 실행기가 꺼져 있어요 — loadtest/tools/demo-agent.cmd (또는 node loadtest/tools/demo-agent.js)');
log(`k6 계정 ${USERS}개 준비 (태그 ${TAG})`);
const startAgent = (body) => pp.evaluate(async ([a, b]) => {
  const r = await fetch(a + '/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
  return { status: r.status, j: await r.json() };
}, [AGENT, body]);
const agentJob = () => pp.evaluate(async (a) => (await (await fetch(a + '/status')).json()).job, AGENT);
const s1 = await startAgent({ step: 'accounts', users: USERS, tag: TAG });
if (s1.status !== 200) throw new Error(`계정 준비 시작 실패: ${s1.j.error}`);
for (;;) {
  await sleep(2000);
  const j = await agentJob();
  if (j && !j.running) {
    if (j.code !== 0 || j.failed) throw new Error(`계정 준비 실패: ${j.failed || j.code}`);
    break;
  }
}

log('예매할 사람 계정 만들고 로그인');
const who = `video${Date.now().toString(36).slice(-6)}@loadtest.example.com`;
const pw = 'macro1234!'; // 시험 계정 공통 비밀번호 (ScreenMacro.MACRO_PASSWORD와 같음, 가짜 도메인)
const phone = `010${String(Math.floor(10000000 + Math.random() * 89999999))}`;
const v = await call('/api/v1/auth/verify', { method: 'POST', body: { name: '시연자', phone, provider: 'MOCK_PASS' } });
if (!v.j.verificationToken) throw new Error(`본인인증 실패 ${v.status} ${v.j.message || ''}`);
const su = await call('/api/v1/auth/signup', { method: 'POST', body: { verificationToken: v.j.verificationToken, email: who, password: pw } });
if (su.status >= 300) throw new Error(`가입 실패 ${su.status} ${su.j.message || ''}`);
const li = await call('/api/v1/auth/login', { method: 'POST', body: { email: who, password: pw, remember: true } });
if (!li.j.accessToken) throw new Error(`로그인 실패 ${li.status} ${li.j.message || ''}`);
log(`  ${who}`);

// 관리자 화면도 쿠키로 들어가게. 위의 관리자 로그인 API가 이미 관리자 리프레시 쿠키를 남겼으면 로그인 화면이 바로 넘어간다
await pp.goto(BASE + '/admin/dashboard');
await pp.waitForURL(/\/admin\/(dashboard|login)/, { timeout: 20000 });
await sleep(1500);
if (pp.url().includes('/admin/login')) {
  await pp.fill('#lid', ADMIN_ID);
  await pp.fill('#pw', ADMIN_PW);
  await pp.click('button[type=submit]');
  await pp.waitForURL(/\/admin\/(?!login)/, { timeout: 20000 });
}
await pp.evaluate(() => {
  localStorage.setItem('jejari.bigdata.split', '64'); // 처음엔 위(예매)를 크게
  localStorage.setItem('jejari.bigdata.fold', '0');
  localStorage.removeItem('jejari.bigdata.win'); // 창 배치는 처음 배치로
});
const state = await prep.storageState();
await prep.close();

// ------------------------------------------------------------ 촬영

const ctx = await browser.newContext({
  viewport: { width: W, height: H },
  storageState: state,
  recordVideo: { dir: OUT, size: { width: W, height: H } },
});
// 빨간 마우스 표시 (위 문서에만 — 사용자 화면 iframe 위에도 보이게 맨 위에 그린다)
await ctx.addInitScript(() => {
  if (window !== window.top) return;
  const css = `
    #rec-mark{position:fixed;z-index:2147483647;pointer-events:none;left:0;top:0;width:26px;height:26px;border-radius:50%;
      background:rgba(255,45,45,.88);border:3px solid #fff;box-shadow:0 0 0 2px rgba(255,45,45,.55),0 4px 14px rgba(0,0,0,.35);
      transition-property:left,top,width,height,border-radius,background,border-width,box-shadow;transition-timing-function:cubic-bezier(.3,.7,.2,1);
      transition-duration:.6s;box-sizing:border-box}
    /* 12-02: 바깥을 어둡게 하던 그림자(화면 전체가 깜박여 보임)는 뺐다. 테두리·빛만 */
    #rec-mark.box{background:rgba(255,45,45,.06);border:5px solid #FF2D2D;border-radius:14px;
      box-shadow:0 0 26px rgba(255,45,45,.75)}
    #rec-mark.press{transform:scale(.7);transition:transform .12s,left .6s,top .6s}
    #rec-label{position:fixed;z-index:2147483647;pointer-events:none;left:0;top:0;opacity:0;transform:translateY(6px);
      transition:opacity .35s,transform .35s;background:#FF2D2D;color:#fff;font:800 22px/1.3 'Pretendard','Noto Sans KR',sans-serif;
      padding:8px 16px;border-radius:10px;box-shadow:0 6px 18px rgba(0,0,0,.35);white-space:nowrap}
    #rec-label.on{opacity:1;transform:none}
    #rec-ring{position:fixed;z-index:2147483646;pointer-events:none;width:26px;height:26px;border-radius:50%;border:3px solid #FF2D2D;opacity:0}
    #rec-ring.go{animation:rec-ring .55s ease-out}
    #rec-mark.off{opacity:0!important;transition:opacity .25s}
    #rec-cap{position:fixed;z-index:2147483647;pointer-events:none;left:50%;bottom:44px;transform:translate(-50%,10px);opacity:0;
      transition:opacity .35s,transform .35s;background:rgba(12,20,31,.86);color:#fff;font:700 26px/1.35 'Pretendard','Noto Sans KR',sans-serif;
      padding:12px 26px;border-radius:12px;box-shadow:0 8px 24px rgba(0,0,0,.35);white-space:nowrap}
    #rec-cap.on{opacity:1;transform:translate(-50%,0)}
    @keyframes rec-ring{from{opacity:.9;transform:scale(1)}to{opacity:0;transform:scale(3)}}`;
  const add = () => {
    if (document.getElementById('rec-mark')) return;
    const st = document.createElement('style');
    st.textContent = css;
    document.head.appendChild(st);
    for (const id of ['rec-ring', 'rec-mark', 'rec-label', 'rec-cap']) {
      const d = document.createElement('div');
      d.id = id;
      document.body.appendChild(d);
    }
  };
  const $ = (id) => document.getElementById(id);
  window.__rec = {
    dot(x, y, ms = 600) {
      add();
      const m = $('rec-mark');
      m.style.transitionDuration = `${ms}ms`;
      m.classList.remove('box', 'off');
      Object.assign(m.style, { left: `${x - 13}px`, top: `${y - 13}px`, width: '26px', height: '26px' });
      $('rec-label').classList.remove('on');
    },
    // 빨간 표시 끄기 (예매 화면을 조작하는 동안)
    hide() {
      add();
      $('rec-mark').classList.add('off');
      $('rec-label').classList.remove('on');
    },
    // 아래쪽 자막 (빨간색 아님). null이면 내림
    // 자막 가로 위치 (좌우 반반이면 왼쪽 칸 가운데)
    capAt(left) {
      add();
      $('rec-cap').style.left = left;
    },
    caption(text) {
      add();
      const c = $('rec-cap');
      if (text) c.textContent = text;
      c.classList.toggle('on', !!text);
    },
    click(x, y) {
      add();
      const r = $('rec-ring');
      Object.assign(r.style, { left: `${x - 13}px`, top: `${y - 13}px` });
      r.classList.remove('go');
      void r.offsetWidth;
      r.classList.add('go');
      const m = $('rec-mark');
      m.classList.add('press');
      setTimeout(() => m.classList.remove('press'), 140);
    },
    box(b, label, ms = 650) {
      add();
      const pad = 12;
      const m = $('rec-mark');
      m.style.transitionDuration = `${ms}ms`;
      m.classList.add('box');
      Object.assign(m.style, { left: `${b.x - pad}px`, top: `${b.y - pad}px`, width: `${b.width + pad * 2}px`, height: `${b.height + pad * 2}px` });
      const l = $('rec-label');
      l.textContent = label || '';
      if (label) {
        const lw = Math.min(window.innerWidth - 20, label.length * 22 + 40);
        const above = b.y - pad - 56 > 6;
        Object.assign(l.style, {
          left: `${Math.max(10, Math.min(window.innerWidth - lw - 10, b.x - pad))}px`,
          top: `${above ? b.y - pad - 56 : b.y + b.height + pad + 10}px`,
        });
        setTimeout(() => l.classList.add('on'), ms * 0.6);
      }
    },
  };
});

const page = await ctx.newPage();
const q = new URLSearchParams({ video: '1', run: RUN_ID, users: String(USERS), spread: String(SPREAD), human: String(HUMAN), tag: TAG, from: FROM, to: TO });
await page.goto(`${BASE}/admin/bigdata?${q}`);
await page.waitForSelector('.bd-board-head button:has-text("몰림 시작")', { timeout: 30000 });
const userFrame = () => page.frames().find((f) => f.parentFrame() && f.url().startsWith(BASE));
const fr = page.frameLocator('iframe[title="실제 사용자 화면"]');
// 사용자 화면: 서울 → 부산, 그 날짜 0시부터, 1명 (조건이 채워진 검색 화면)
await page.waitForFunction(() => document.querySelector('iframe[title="실제 사용자 화면"]'));
await sleep(1500);
await userFrame().goto(`${BASE}/?${new URLSearchParams({ from: FROM, to: TO, date: DATE, time: '00:00', adult: '1' })}`);
await fr.locator('button:has-text("열차 찾기")').waitFor({ timeout: 20000 });
await sleep(2500); // 관제 숫자가 한 번 들어오게

let mx = W / 2;
let my = H / 2;
await page.evaluate(([x, y]) => window.__rec.dot(x, y, 10), [mx, my]);
await page.mouse.move(mx, my);

async function moveTo(x, y, ms) {
  const d = Math.hypot(x - mx, y - my);
  const t = ms ?? Math.min(1100, Math.max(350, d * 0.9));
  await page.evaluate(([x, y, t]) => window.__rec.dot(x, y, t), [x, y, t]);
  await page.mouse.move(x, y, { steps: Math.max(6, Math.round(t / 16)) });
  await sleep(Math.max(0, t - Math.round(t / 16) * 2));
  mx = x;
  my = y;
}
const center = (b) => [b.x + b.width / 2, b.y + b.height / 2];
/** 부드러운 스크롤·배치가 끝나 위치가 멈출 때까지 (두 번 연속 같은 자리) */
async function stableBox(loc) {
  let prev = null;
  for (let i = 0; i < 20; i++) {
    const b = await loc.boundingBox();
    if (b && prev && Math.abs(b.x - prev.x) < 1 && Math.abs(b.y - prev.y) < 1) return b;
    prev = b;
    await sleep(120);
  }
  return prev;
}
async function clickOn(loc, pause = 350) {
  await loc.waitFor({ state: 'visible', timeout: 30000 });
  // 누를 것을 화면 가운데까지 부드럽게 끌어내려 보여 준 뒤 누른다 (12-02: 예매 화면 아래가 잘려 버튼이 안 보이던 것)
  const moved = await loc.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const h = el.ownerDocument.defaultView.innerHeight;
    if (r.top >= h * 0.2 && r.bottom <= h * 0.8) return false;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return true;
  }).catch(() => false);
  if (moved) await sleep(900);
  let b = await stableBox(loc);
  await moveTo(...center(b));
  await sleep(pause);
  b = await stableBox(loc); // 점이 가는 동안 화면이 움직였으면 다시 맞춤
  const [x, y] = center(b);
  if (Math.hypot(x - mx, y - my) > 3) await moveTo(x, y, 250);
  await page.evaluate(([x, y]) => window.__rec.click(x, y), [x, y]);
  await page.mouse.click(x, y);
  await sleep(250);
}
/** 예매 화면 조작도 빨간 커서를 보이며 누른다 (12-02: 커서가 있어야 보기 편함) */
const userClick = (loc, pause = 350) => clickOn(loc, pause);
const caption = (t) => page.evaluate((t) => window.__rec.caption(t), t);
const hideMark = () => page.evaluate(([x, y]) => window.__rec.dot(x, y, 300), [mx, my]); // 네모·라벨을 접고 커서로
const setView = async (v, ms = 900) => {
  await page.evaluate((v) => window.__bdView?.(v), v);
  await sleep(ms);
};
async function spot(loc, label, hold = 2600) {
  await loc.waitFor({ state: 'visible', timeout: 15000 });
  const b = await stableBox(loc);
  const [x, y] = center(b);
  await moveTo(x, y);
  await page.evaluate(([b, l]) => window.__rec.box(b, l), [b, label]);
  await sleep(hold);
  await page.evaluate(([x, y]) => window.__rec.dot(x, y, 450), [x, y]);
  await sleep(450);
}
const framePath = () => new URL(userFrame().url()).pathname;
async function waitPath(test, ms, what) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (test(framePath())) return;
    await sleep(250);
  }
  throw new Error(`${what}: ${ms / 1000}초 안에 넘어가지 않음 (지금 ${framePath()})`);
}

const t0 = Date.now();
let failed = null;
let ok = false;
log('촬영 시작');
try {
await sleep(1200);

// 1) 몰림 시작 (full: 대시보드만 크게 · win: 오른쪽 대시보드 창에서)
if (LAYOUT === 'full') await setView('board', 1200);
if (LAYOUT === 'win') await setView('win', 1200);
if (LAYOUT === 'half') {
  await setView('half', 1200);
  await page.evaluate(() => window.__rec.capAt('25%'));
}
const kpi = (i) => page.locator('.bd-kpi').nth(i);
await clickOn(page.locator('.bd-board-head button:has-text("몰림 시작")'), 600);
log(`몰림 시작 ${USERS}명`);
await sleep(2500);
await spot(LAYOUT === 'win' ? kpi(6) : page.locator('.bd-side .bd-card').nth(1), `지금 ${USERS}명이 한꺼번에 예매하러 몰려요`, 2600);

// 2) 사용자 화면에서 직접 예매 (빨간 표시 없이, 아래 자막만)
await hideMark();
if (LAYOUT === 'full') await setView('user', 1200);
await caption('그 사이 실제 사용자 화면에서 직접 예매해 볼게요');
await sleep(1600);
await userClick(fr.locator('button:has-text("열차 찾기")'));
const card = fr.locator(`[data-run-id="${RUN_ID}"]`);
await card.waitFor({ timeout: 20000 });
await sleep(900);
await userClick(card.locator('button', { hasText: /^예매하기$/ }), 500);
log('예매하기 → 대기열');
await sleep(1200);
if (framePath().includes('/queue') || !framePath().includes('/seats')) {
  await caption(`나도 ${USERS}명과 같은 대기열에 줄 섰어요`);
  if (LAYOUT === 'win' || LAYOUT === 'half') {
    // 기다리는 동안 오른쪽 숫자를 짚는다 (대시보드 쪽이라 빨간 표시 사용)
    await sleep(800);
    await spot(kpi(1), '대기열 — 지금 같이 기다리는 사람', 2400).catch(() => {});
    await hideMark();
  }
}
await waitPath((p) => p.startsWith(`/runs/${RUN_ID}/seats`), 180000, '대기열');
log('좌석 화면');
await caption('차례가 되어 좌석을 골라요');
await fr.locator('button.seat.free >> visible=true').first().waitFor({ timeout: 20000 });
await sleep(1200);
// 사람이 많으면 고른 좌석을 먼저 뺏길 수 있다 → "이미 선택된 좌석이에요" 창이 뜨면 창의 [나란히 빈 좌석 골라 주기]로 다시 (사람도 그렇게 함)
const taken = fr.locator('[role=alertdialog]:visible');
let autoPicked = false;
for (let tryNo = 1; ; tryNo++) {
  if (!autoPicked) {
    const seats = fr.locator('button.seat.free >> visible=true');
    const n = await seats.count();
    if (!n) throw new Error('빈 좌석이 없음 (매진)');
    await userClick(seats.nth(Math.min(n - 1, Math.floor(Math.random() * Math.min(n, 12)))), 450);
    await sleep(500);
  }
  autoPicked = false;
  await userClick(fr.locator('button:visible', { hasText: /좌석 잡기/ }).first(), 400);
  // 결제 화면으로 넘어가거나, 뺏김 창·안내가 뜰 때까지 (서버가 바쁘면 "좌석 잡는 중…"이 오래 감)
  const t1 = Date.now();
  let moved = false;
  let lost = false;
  while (Date.now() - t1 < 40000) {
    if (framePath().startsWith('/pay/')) { moved = true; break; }
    if (await taken.count().catch(() => 0)) { lost = true; break; }
    const busy = await fr.locator('button:visible', { hasText: /잡는 중/ }).count().catch(() => 0);
    const alerts = await fr.locator('[role=alert]').count().catch(() => 0);
    if (!busy && alerts && Date.now() - t1 > 1500) break;
    await sleep(300);
  }
  if (moved) break;
  log(`  좌석 잡기 ${tryNo}번째 안 됨${lost ? ': 다른 사람이 먼저 잡음' : ''}`);
  if (tryNo >= 5) {
    await page.screenshot({ path: path.join(OUT, `seat-fail-${tryNo}.png`) });
    throw new Error('좌석 잡기: 결제 화면으로 넘어가지 않음');
  }
  if (lost) {
    await caption('다른 사람이 먼저 잡았어요 — 나란히 빈 좌석으로 다시');
    await sleep(1400);
    await userClick(taken.locator('button', { hasText: '나란히 빈 좌석' }), 400);
    await taken.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
    await sleep(900);
    autoPicked = await fr.locator('button:visible', { hasText: /좌석 잡기/ }).count().then((c) => c > 0).catch(() => false);
  } else {
    await caption('다른 좌석으로 다시');
    await sleep(800);
  }
}
log('결제 화면');
await caption('좌석을 잡았어요 — 결제');
await sleep(1500);
await userClick(fr.locator('button:visible', { hasText: /결제하기$/ }).first(), 600);
await waitPath((p) => p.endsWith('/result'), 40000, '결제');
log('결제 결과');
await sleep(1200);
const resultText = await fr.locator('main').innerText().catch(() => '');
ok = !/승인 안 됨|실패|막혔|제한/.test(resultText.slice(0, 400));
await caption(ok ? '예매 완료! 몰리는 중에도 내 표는 정상으로' : '결제 결과');
await sleep(3200);
await caption(null);

// 3) 관제를 크게 (좌우 반반은 그대로 오른쪽을 짚음)
if (LAYOUT === 'half') {
  await page.evaluate(([x, y]) => window.__rec.dot(x, y, 400), [W * 0.75, H / 2]);
  mx = W * 0.75;
  my = H / 2;
  await sleep(500);
} else if (LAYOUT === 'full' || LAYOUT === 'win') {
  await setView('board', 1400);
  await page.evaluate(([x, y]) => window.__rec.dot(x, y, 400), [W / 2, H / 2]);
  mx = W / 2;
  my = H / 2;
  await sleep(500);
} else {
  const bar = page.locator('.bd-bar');
  const bb = await bar.boundingBox();
  await moveTo(bb.x + bb.width / 2, bb.y + bb.height / 2, 700);
  await page.mouse.down();
  const toY = H * 0.3;
  for (let i = 1; i <= 30; i++) {
    const y = bb.y + bb.height / 2 + ((toY - (bb.y + bb.height / 2)) * i) / 30;
    await page.mouse.move(mx, y);
    await page.evaluate(([x, y]) => window.__rec.dot(x, y, 30), [mx, y]);
    await sleep(25);
  }
  my = toY;
  await page.mouse.up();
  await sleep(1400);
}
log('관제 짚기');

await spot(kpi(0), '초당 요청 — 지금 서버로 몰리는 양', 2800);
await spot(kpi(1), '대기열 — 순서대로 줄 세워 받음', 2600);
await spot(page.locator('.bd-flow'), '요청 하나하나가 점: 사용자 → 업무 → 앱 → Redis·Oracle·MongoDB·Kafka', 3600);
await spot(kpi(2), '응답 시간 p95', 2200);
await spot(kpi(4), '서버 오류 0% — 몰려도 무너지지 않음', 2800);
await spot(kpi(5), '행동 로그 — Kafka → MongoDB로 한 건도 안 놓치고 적재', 2800);
await spot(page.locator('.bd-charts'), '몰린 순간부터의 흐름', 2800);
await spot(page.locator('.bd-side .bd-card').nth(0), '좌석이 실시간으로 팔려 나감', 2600);
await spot(page.locator('.bd-side .bd-card').nth(2), '이 서버 실측: 동시 600명 · 오류 0%', 3000);
// 4) 끝: 예매 완료 화면과 관제를 한 화면에
if (LAYOUT === 'half') {
  await hideMark();
  await page.evaluate(() => window.__rec.capAt('50%'));
  await caption('예매 완료 화면과 그 순간의 서버 — 한 화면에');
  await sleep(3500);
  await caption(null);
} else if (LAYOUT === 'full' || LAYOUT === 'win') {
  await hideMark();
  await setView(LAYOUT === 'win' ? 'win' : 'split', 1600);
  await caption('예매 완료 화면과 그 순간의 서버 — 한 화면에');
  await sleep(3500);
  await caption(null);
} else {
  await moveTo(W / 2, H * 0.62, 900);
}
await sleep(2000);
} catch (e) {
  failed = e;
  log('중간에 멈춤:', e.message);
  await page.screenshot({ path: path.join(OUT, 'failed.png') }).catch(() => {});
}

const job = await page.evaluate(async (a) => (await (await fetch(a + '/status')).json()).job, AGENT).catch(() => null);
const video = page.video();
await ctx.close();
const file = path.join(OUT, `bigdata-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}.webm`);
await video.saveAs(file);
await video.delete().catch(() => {});
await browser.close();
log(`끝 ${Math.round((Date.now() - t0) / 1000)}초 → ${file}`);
if (failed) process.exitCode = 1;
log(`위 예매: ${failed ? '중간에 멈춤' : ok ? '완료' : '결과 확인 필요'} · k6: ${job ? `${job.desc} · ${job.running ? '도는 중' : '끝'}${job.summary?.[0] ? ' · ' + job.summary[0].join(' ') : ''}` : '-'}`);
