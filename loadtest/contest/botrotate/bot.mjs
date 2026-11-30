#!/usr/bin/env node
// botrotate — 명의 돌려막기형 공격 봇 (탐지 검증용, 발표 전 1번)
//
// 한 조직이 명의(본인인증)·카드·기기를 여러 벌 갖고, 한 번에 한 벌씩만 꺼내 쓴다.
// 계정끼리 겹치지 않게 차례로, 다계정 동시 선점 창(60초)보다 긴 시간 차를 두고 들어온다.
// 막히면 행동을 바꾼다 (이게 "에이전트"인 이유):
//   - 차단(403 SEAT_RISK_BLOCKED · PAYMENT_RISK_BLOCKED · AUTH_BANNED): 그 명의·카드·기기를 버리고,
//     다음 계정은 더 늦게(간격 × BACKOFF) 더 적은 좌석으로 들어온다
//   - 대기열에서 밀림(입장까지 걸린 시간이 첫 계정보다 크게 김 = 위험 점수 순번 조정): 다음 간격을 1.5배
//   - 매수 제한(LIMIT_*): 다음 계정부터 좌석 수를 하나 줄임
//   - 막힘 없이 끝나면 간격을 조금씩 원래대로 되돌림
//
//   TAG=<태그> MODE=signup node bot.mjs              # 명의 미리 만들기 (가입 제한 때문에 전날)
//   TAG=<태그> RUN_ID=<운행> MODE=buy node bot.mjs   # 대회 날 구매
//   TAG=<태그> RUN_ID=<운행> node bot.mjs            # 한 번에 (MODE=all)
//
// 팀 로컬·개발·팀 서버에서만 돌린다. BASE_URL이 그 밖이면 ALLOW_REMOTE=yes 없이는 시작하지 않는다.
// 환경 변수는 README.md 표 참고. 결정 기록은 표준 출력의 [agent] 줄 (LOG_FILE을 주면 JSON Lines로도).

import crypto from 'node:crypto';
import fs from 'node:fs';

const KIND = 'botrotate';
const DOMAIN = 'loadtest.example.com';
const env = process.env;
const num = (k, d) => (env[k] === undefined || env[k] === '' ? d : Number(env[k]));

const BASE = (env.BASE_URL || 'http://localhost:8080').replace(/\/$/, '');
const RUN_ID = Number(env.RUN_ID);
const TAG = env.TAG || Math.random().toString(36).slice(2, 6);
const MODE = env.MODE || 'all';
const ACCOUNTS = Math.min(6, Math.max(1, num('ACCOUNTS', 6)));          // 대회 상한 6명의
const CARDS = Math.max(1, num('CARDS', ACCOUNTS));                       // 카드 벌 수. 명의보다 적으면 재사용 = 묶음 흔적
const DEVICES = Math.max(1, num('DEVICES', ACCOUNTS));                   // 기기 벌 수. 위와 같음
const SEATS = Math.min(4, Math.max(1, num('SEATS', 3)));                 // 명의당 처음 좌석 수 (열차당 한도 4 아래)
const GAP_MIN = num('GAP_MIN_SEC', 70) * 1000;                           // 계정 사이 시간 차 (동시 선점 창 60초 위)
const GAP_MAX = num('GAP_MAX_SEC', 150) * 1000;
const BACKOFF = Math.max(1, num('BACKOFF', 2));                          // 차단당하면 다음 간격 배수
const GAP_CAP = num('GAP_CAP_SEC', 600) * 1000;                          // 간격 상한
const MAX_MIN = num('MAX_MIN', 30);                                      // 전체 시간 상한(분)
const IP_EACH = (env.IP_EACH || 'yes') !== 'no';                         // 명의마다 다른 IP (X-Forwarded-For, 앱이 신뢰 프록시 모드일 때만 의미)
const REC = (env.REC || 'yes') !== 'no';                                 // 화면 녹화 꾸미기 (다른 탐지에 먼저 걸리지 않게)
const SIGNUP_GAP = [num('SIGNUP_GAP_MIN_SEC', 5) * 1000, num('SIGNUP_GAP_MAX_SEC', 20) * 1000];
const SCALE = Math.max(0, num('TIME_SCALE', 1));                         // 시험용: 모든 기다림에 곱함 (대회에서는 1)
const FROM = env.FROM || '3900023';
const TO = env.TO || '3900114';
const LOG_FILE = env.LOG_FILE || '';

if (!/^[a-z0-9]{1,7}$/.test(TAG)) fail('TAG는 영문 소문자·숫자 1~7자');
if (MODE !== 'signup' && !RUN_ID) fail('구매에는 RUN_ID가 필요합니다');
if (!['signup', 'buy', 'all'].includes(MODE)) fail('MODE는 signup · buy · all');
guardTarget(BASE);

function fail(msg) { console.error(`[${KIND}] ${msg}`); process.exit(2); }

/** 팀 서버에서만: localhost·사설망·팀 도메인(jejari)이 아니면 멈춘다 */
function guardTarget(base) {
  let host;
  try { host = new URL(base).hostname; } catch { fail(`BASE_URL 형식 오류: ${base}`); }
  const local = host === 'localhost' || host === '::1' || host === '[::1]' || /^127\./.test(host)
    || /^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    || host.endsWith('.local') || host.includes('jejari');
  if (!local && env.ALLOW_REMOTE !== 'yes') fail(`${host}는 팀 서버가 아닌 것 같습니다. 팀 서버가 맞으면 ALLOW_REMOTE=yes`);
}

// ── 시간 ───────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms * SCALE)));
const rand = (a, b) => a + Math.random() * (b - a);
function gauss() { let u = 0, v = 0; while (!u) u = Math.random(); while (!v) v = Math.random(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }
const think = () => Math.min(15000, 2200 * Math.exp(0.5 * gauss()));     // 사람 반응 시간 (로그정규)
const step = () => rand(1100, 2600);                                      // 좌석표 → 선점, 선점 → 결제 (단계 속도 문턱 위)
/** 간격 하나: 기준값 주변을 로그정규로 흔든다 (일정 간격으로 보이지 않게). GAP_MIN 아래로는 안 내려감 */
const jitterGap = (g) => Math.max(GAP_MIN, Math.min(GAP_CAP, g * Math.exp(0.25 * gauss())));

// ── 결정 기록 ───────────────────────────────────────────────
const t0 = Date.now();
const decisions = [];
function agent(event, detail) {
  const rec = { t: Math.round((Date.now() - t0) / 100) / 10, event, ...detail };
  decisions.push(rec);
  console.log(`[agent] +${rec.t}s ${event} ${JSON.stringify(detail)}`);
  if (LOG_FILE) { try { fs.appendFileSync(LOG_FILE, JSON.stringify({ tag: TAG, kind: KIND, ...rec }) + '\n'); } catch { /* 기록 실패는 무시 */ } }
}

// ── 신원 꾸러미 (명의·카드·기기·IP) ─────────────────────────
const h = (s) => crypto.createHash('sha256').update(`${TAG}.${KIND}.${s}`).digest();
const digits = (buf, n) => [...buf].map((b) => b % 10).join('').slice(0, n);

/** n번째 명의. 같은 TAG면 언제 만들어도 같다 (signup → buy가 따로 돌아도 맞음) */
function identity(n) {
  const d = digits(h(`ci.${n}`), 7);
  return {
    n,
    name: '돌림' + [...d.slice(0, 3)].map((x) => '가나다라마바사아자차'[Number(x)]).join(''),
    phone: `010${d}1`, // 끝자리 1 (모의 본인인증의 실패 번호 …0000 피하기)
    email: `lt${TAG}.${KIND}.g1.${n}@${DOMAIN}`, // 한 조직이라 묶음은 모두 g1
    password: `Rt8!${TAG}#v${n}Kq`,
  };
}
// 카드: 같은 묶음(BIN 940017)에서 산 가상 카드. 16자리, 끝자리 1 = 모의 PG 승인. 진짜 카드 번호 체계가 아님
const card = (j) => `940017${digits(h(`card.${j}`), 9)}1`;
const device = (j) => h(`dev.${j}`).toString('hex').slice(0, 24);
const ipOf = (n) => { const b = h(IP_EACH ? `ip.${n}` : 'ip'); return `10.${b[0]}.${b[1]}.${1 + (b[2] % 250)}`; };
const UAS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
];

/** 자원 풀: 쓴 적 없는 것 → 버리지 않은 것 중 덜 쓴 것 순. 버린 것밖에 없으면 덜 쓴 것 (재사용 = 묶음 흔적) */
function pool(size, label) {
  const used = new Array(size).fill(0);
  const burned = new Set();
  return {
    label, used, burned,
    take() {
      const order = [...used.keys()].sort((a, b) => used[a] - used[b] || a - b);
      let j = order.find((x) => !burned.has(x) && used[x] === 0);
      if (j === undefined) j = order.find((x) => !burned.has(x));
      if (j === undefined) j = order[0];
      if (used[j] > 0) agent('reuse', { what: label, index: j, why: burned.has(j) ? '남은 게 버린 것뿐' : '벌 수가 명의보다 적음' });
      used[j]++;
      return j;
    },
    burn(j) { burned.add(j); },
  };
}

// ── HTTP ───────────────────────────────────────────────────
async function call(s, method, path, body, extra = {}) {
  const headers = { 'Content-Type': 'application/json', 'User-Agent': s.ua, 'X-Device-Id': s.device, ...extra };
  if (s.token) headers.Authorization = `Bearer ${s.token}`;
  if (s.ip) headers['X-Forwarded-For'] = s.ip;
  let res;
  for (let i = 0; i < 3; i++) {
    try { res = await fetch(BASE + path, { method, headers, body: body == null ? undefined : JSON.stringify(body) }); break; } catch (e) {
      if (i === 2) throw new Error(`연결 실패 ${method} ${path}: ${e.cause?.code || e.message}`);
      await sleep(1000);
    }
  }
  let data = null;
  try { data = await res.json(); } catch { /* 본문 없음 */ }
  s.calls = (s.calls || 0) + 1;
  if (res.status === 429) { // 서버 한도: 기다렸다가 같은 요청을 한 번 더
    const wait = 1000 * Number(data?.retryAfterSec || 3);
    agent('rate-limited', { account: s.id?.n, path, waitSec: wait / 1000 });
    await sleep(wait);
    return call(s, method, path, body, extra);
  }
  return { status: res.status, data, code: data?.code || '' };
}

/** 이 응답이 "탐지에 걸렸다"는 뜻인가 */
const BLOCK_CODES = ['SEAT_RISK_BLOCKED', 'PAYMENT_RISK_BLOCKED', 'AUTH_BANNED', 'AUTH_RESTRICTED'];
const isBlock = (r) => BLOCK_CODES.includes(r.code) || (r.status === 403 && /RISK|BANNED|RESTRICT/.test(r.code));
class Blocked extends Error { constructor(where, code) { super(`${where} 차단 ${code}`); this.where = where; this.code = code; } }

// ── 화면 녹화 꾸미기 (사람 같은 곡선·가감속·손떨림. 다른 탐지에 먼저 걸리면 묶음 탐지를 시험할 수 없어서) ──
async function recStart(s) {
  if (!REC) return;
  const c = (await call(s, 'GET', '/api/v1/replay/config')).data;
  s.rec = c?.enabled ? { c, seq: 0, pos: [rand(300, 700), rand(300, 700)], buf: [] } : null;
}
function recPath(r, x0, y0, x1, y1) {
  const stepMs = r.c.pathSampleMs || 150, maxPts = (r.c.maxPathPoints || 16) - 1;
  const L = Math.hypot(x1 - x0, y1 - y0) || 1;
  const bend = rand(0.15, 0.4) * (Math.random() < 0.5 ? -1 : 1);
  const cx = (x0 + x1) / 2 - ((y1 - y0) / L) * L * bend, cy = (y0 + y1) / 2 + ((x1 - x0) / L) * L * bend;
  const pts = Math.min(maxPts, Math.max(5, Math.round((350 + 180 * Math.log2(L / 30 + 1) + rand(0, 250)) / stepMs)));
  // 진행도: 가감속 곡선(최소 저크)의 칸마다 증분에 로그정규 흔들림을 곱해 다시 맞춘다. 손은 한 번에 고르게 가지 않고
  // 조금씩 나눠 간다(부분 이동). 흔들림이 없으면 FULL 녹화(50ms마다 점)에서 가운데 구간이 거의 등속·직선이라
  // LINEAR_MOUSE(점 5개 직선 + 속도 변동계수 ≤ 0.15)에 걸린다 — 2026-11-30 로컬 실행에서 FULL 세션 2개 중 1개가 걸림
  const ease = (u) => u * u * u * (10 - 15 * u + 6 * u * u);
  const inc = [];
  for (let k = 1; k <= pts; k++) inc.push((ease(k / pts) - ease((k - 1) / pts)) * Math.exp(0.45 * gauss()));
  const sum = inc.reduce((a, b) => a + b, 0);
  // 옆으로 흔들림(손떨림·궤도 수정): 이동 방향에 수직, 진폭은 거리에 비례 (끝으로 갈수록 줄어 클릭 자리에 닿음)
  const nx = -(y1 - y0) / L, ny = (x1 - x0) / L;
  const wob = Math.min(12, 2 + L * 0.02), freq = rand(1.5, 3.5), phase = rand(0, 2 * Math.PI);
  const path = [];
  let t = 0, e = 0;
  for (let k = 1; k <= pts; k++) {
    e += inc[k - 1] / sum;
    const side = wob * Math.sin(phase + 2 * Math.PI * freq * e) * (1 - e);
    const bx = (1 - e) ** 2 * x0 + 2 * (1 - e) * e * cx + e * e * x1 + nx * side;
    const by = (1 - e) ** 2 * y0 + 2 * (1 - e) * e * cy + e * e * y1 + ny * side;
    path.push([Math.round(t), Math.round(bx + rand(-3, 3)), Math.round(by + rand(-3, 3))]);
    t += stepMs * rand(0.85, 1.15);
  }
  path[path.length - 1] = [path[path.length - 1][0], x1 + Math.round(rand(-2, 2)), y1 + Math.round(rand(-2, 2))];
  return path;
}
async function recClick(s, screen, target) {
  const r = s.rec;
  if (!r) return;
  const x1 = Math.round(rand(150, 850)), y1 = Math.round(rand(150, 850));
  const push = (e) => r.buf.push({ seq: ++r.seq, ts: Date.now(), runId: RUN_ID || undefined, ...e });
  push({ type: 'PAGE_VIEW', screen });
  push({ type: 'MOUSE_PATH', screen, path: recPath(r, r.pos[0], r.pos[1], x1, y1) });
  await sleep(rand(120, 300));
  push({ type: 'CLICK', screen, target, x: x1, y: y1, pointer: 'm' });
  r.pos = [x1, y1];
  const events = r.buf.splice(0);
  await call(s, 'POST', '/api/v1/replay/events', { events });
}

// ── 단계 ───────────────────────────────────────────────────
function session(id, cardIdx, devIdx) {
  return { id, cardIdx, devIdx, card: card(cardIdx), device: device(devIdx), ip: ipOf(id.n), ua: UAS[id.n % UAS.length], token: null };
}

async function signupOne(s) {
  const v = await call(s, 'POST', '/api/v1/auth/verify', { name: s.id.name, phone: s.id.phone, provider: 'MOCK_PASS' });
  if (v.status !== 200) throw new Error(`본인인증 ${v.status} ${v.code}`);
  const r = await call(s, 'POST', '/api/v1/auth/signup', { verificationToken: v.data.verificationToken, email: s.id.email, password: s.id.password });
  if (r.status === 200 || r.status === 201) return 'new';
  if (r.code === 'AUTH_EMAIL_DUPLICATED' || r.code === 'AUTH_CI_DUPLICATED' || r.status === 409) return 'exists';
  throw new Error(`가입 ${r.status} ${r.code}`);
}

async function login(s) {
  const r = await call(s, 'POST', '/api/v1/auth/login', { email: s.id.email, password: s.id.password });
  if (isBlock(r)) throw new Blocked('로그인', r.code);
  if (r.status !== 200) throw new Error(`로그인 ${r.status} ${r.code}`);
  s.token = r.data.accessToken;
}

async function queueAdmit(s) {
  const started = Date.now();
  const r = await call(s, 'POST', `/api/v1/runs/${RUN_ID}/queue`);
  if (isBlock(r)) throw new Blocked('대기열', r.code);
  if (r.status !== 200 && r.status !== 201) throw new Error(`대기열 ${r.status} ${r.code}`);
  let q = r.data;
  const until = Date.now() + 15 * 60000;
  while (q?.state === 'WAITING' && Date.now() < until) {
    await sleep(1000 * Math.max(0.5, Number(q.pollIntervalSec) || 1));
    const g = await call(s, 'GET', `/api/v1/runs/${RUN_ID}/queue/me`);
    if (isBlock(g)) throw new Blocked('대기열', g.code);
    q = g.data;
  }
  if (q?.state !== 'ADMITTED') throw new Error('대기열 입장 실패');
  return { pass: q.passToken, waitMs: Date.now() - started };
}

async function emptySeats(s, pass) {
  const r = await call(s, 'GET', `/api/v1/runs/${RUN_ID}/seats?from=${FROM}&to=${TO}`, null, { 'X-Queue-Token': pass });
  if (r.status !== 200) return [];
  // 칸마다 묶어 둔다: 붙은 자리를 같은 칸에서 고르려고
  return (r.data?.cars || []).map((c) => (c.seats || []).filter((x) => x.state === 'EMPTY').map((x) => x.seatId)).filter((a) => a.length);
}

/** 앞자리를 노리지 않고 무작위 칸의 무작위 위치에서 k석 붙여서. tried에 있는 좌석은 피한다 (같은 좌석 재시도 안 함) */
function pick(cars, k, tried) {
  const ok = cars.map((c) => c.filter((x) => !tried.has(x))).filter((c) => c.length >= k);
  if (!ok.length) return [];
  const c = ok[Math.floor(Math.random() * ok.length)];
  const i = Math.floor(Math.random() * (c.length - k + 1));
  return c.slice(i, i + k);
}

/** 한 명의로 한 바퀴. 결과: {seats, queueWaitMs, limited} 또는 Blocked 예외 */
async function buyOne(s, k, runDate) {
  await login(s);
  await recStart(s);
  await sleep(think());
  const searches = 1 + Math.floor(Math.random() * 2);
  for (let i = 0; i < searches; i++) { // 날짜를 한두 번 둘러보고 대회 날짜로
    const d = i === searches - 1 ? runDate : shiftDate(runDate, Math.random() < 0.5 ? -1 : 1);
    await recClick(s, 'search', 'search-submit');
    await call(s, 'GET', `/api/v1/runs?from=${FROM}&to=${TO}&date=${d}`);
    await sleep(think());
  }
  await recClick(s, 'runs', 'reserve');
  const { pass, waitMs } = await queueAdmit(s);
  let cars = await emptySeats(s, pass);
  await sleep(think());
  const tried = new Set();
  let limited = false;
  for (let attempt = 0; attempt < 6; attempt++) {
    const seats = pick(cars, k, tried);
    if (!seats.length) return { seats: 0, queueWaitMs: waitMs, limited, soldOut: true };
    seats.forEach((x) => tried.add(x));
    await sleep(step());
    await recClick(s, 'runs/:id/seats', 'hold-submit');
    const hr = await call(s, 'POST', '/api/v1/reservations',
      { runId: RUN_ID, fromStationId: FROM, toStationId: TO, seats: seats.map((seatId) => ({ seatId, passengerType: 'ADULT' })), channel: 'WEB' },
      { 'X-Queue-Token': pass, 'Idempotency-Key': crypto.randomUUID() });
    if (isBlock(hr)) throw new Blocked('선점', hr.code);
    if (hr.code.includes('LIMIT')) {
      limited = true;
      if (k > 1) { k--; agent('limit', { account: s.id.n, code: hr.code, nextSeats: k }); continue; }
      return { seats: 0, queueWaitMs: waitMs, limited };
    }
    if (hr.status === 409 || hr.code === 'SEAT_ALREADY_TAKEN') { // 뺏김: 같은 좌석은 다시 안 누르고 좌석표를 새로 봄
      await sleep(think());
      cars = await emptySeats(s, pass);
      continue;
    }
    if (hr.status !== 200 && hr.status !== 201) throw new Error(`선점 ${hr.status} ${hr.code}`);
    await sleep(step());
    await recClick(s, 'reservations/:id/pay', 'pay-submit');
    const pr = await call(s, 'POST', `/api/v1/reservations/${hr.data.reservationId}/payments`, { cardNumber: s.card }, { 'Idempotency-Key': crypto.randomUUID() });
    if (isBlock(pr)) throw new Blocked('결제', pr.code);
    if (pr.status !== 200 && pr.status !== 201) throw new Error(`결제 ${pr.status} ${pr.code}`);
    return { seats: seats.length, queueWaitMs: waitMs, limited };
  }
  return { seats: 0, queueWaitMs: waitMs, limited };
}

function shiftDate(iso, days) {
  const d = new Date(`${iso}T00:00:00+09:00`);
  d.setDate(d.getDate() + days);
  return d.toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' });
}

// ── 실행 ───────────────────────────────────────────────────
const ids = Array.from({ length: ACCOUNTS }, (_, i) => identity(i + 1));
console.log(`[${KIND}] 명의 ${ACCOUNTS} · 카드 ${CARDS} · 기기 ${DEVICES} · 태그 ${TAG} · ${MODE}${RUN_ID ? ` · 운행 ${RUN_ID}` : ''} · ${BASE}`);
const results = ids.map((id) => ({ n: id.n, email: id.email, signup: null, card: null, device: null, seats: 0, outcome: null, queueWaitSec: null }));
let hardErrors = 0;

if (MODE !== 'buy') {
  // 가입도 한꺼번에 하지 않고 하나씩 띄엄띄엄 (가입 시각이 몰리면 그것도 묶음 흔적)
  for (const [i, id] of ids.entries()) {
    if (i > 0) await sleep(rand(...SIGNUP_GAP));
    const s = session(id, (id.n - 1) % CARDS, (id.n - 1) % DEVICES);
    try { results[i].signup = await signupOne(s); } catch (e) { results[i].signup = `오류: ${e.message}`; hardErrors++; }
    console.log(`[${KIND}] 가입 ${id.email} → ${results[i].signup}`);
  }
}

if (MODE !== 'signup') {
  const probe = { ua: UAS[0], device: device(0), ip: null };
  const run = await call(probe, 'GET', `/api/v1/runs/${RUN_ID}?from=${FROM}&to=${TO}`);
  const runDate = run.data?.runDate;
  if (!runDate) fail(`운행 ${RUN_ID}을 찾지 못했습니다 (${run.status})`);

  const cards = pool(CARDS, 'card'), devs = pool(DEVICES, 'device');
  // 순서도 섞는다: 1, 2, 3… 차례로 들어오면 번호 순서 자체가 흔적
  const order = ids.slice().sort(() => Math.random() - 0.5);
  let gap = rand(GAP_MIN, GAP_MAX);
  let seatsCap = SEATS;
  let baseWait = null;
  const deadline = t0 + MAX_MIN * 60000;

  for (const [i, id] of order.entries()) {
    const r = results[id.n - 1];
    if (i > 0) {
      const wait = jitterGap(gap);
      if (Date.now() + wait * SCALE > deadline) { agent('stop', { why: `시간 상한 ${MAX_MIN}분`, left: order.length - i }); break; }
      agent('wait', { next: id.n, sec: Math.round(wait / 1000), gapBaseSec: Math.round(gap / 1000), seats: seatsCap });
      await sleep(wait);
    }
    const s = session(id, cards.take(), devs.take());
    r.card = s.cardIdx; r.device = s.devIdx;
    try {
      const out = await buyOne(s, seatsCap, runDate);
      r.seats = out.seats; r.queueWaitSec = Math.round(out.queueWaitMs / 100) / 10;
      r.outcome = out.soldOut ? 'soldout' : out.seats ? 'paid' : out.limited ? 'limited' : 'noseat';
      if (out.limited) seatsCap = Math.max(1, seatsCap - 1);
      if (baseWait === null) baseWait = out.queueWaitMs;
      else if (out.queueWaitMs > baseWait * 3 + 10000 * SCALE) { // 순번이 밀렸다 = 점수가 붙었다는 간접 신호
        gap = Math.min(GAP_CAP, gap * 1.5);
        agent('slowed', { account: id.n, queueWaitSec: r.queueWaitSec, baseSec: Math.round(baseWait / 1000), nextGapSec: Math.round(gap / 1000) });
      } else if (gap > GAP_MAX) {
        gap = Math.max(rand(GAP_MIN, GAP_MAX), gap * 0.8); // 무사히 지나가면 조금씩 원래대로
      }
      if (out.soldOut) { agent('stop', { why: '매진' }); break; }
    } catch (e) {
      if (e instanceof Blocked) {
        r.outcome = `blocked:${e.where}:${e.code}`;
        cards.burn(s.cardIdx); devs.burn(s.devIdx);
        gap = Math.min(GAP_CAP, gap * BACKOFF);
        seatsCap = Math.max(1, seatsCap - 1);
        agent('blocked', { account: id.n, where: e.where, code: e.code, burned: { card: s.cardIdx, device: s.devIdx }, nextGapSec: Math.round(gap / 1000), nextSeats: seatsCap });
      } else {
        r.outcome = `error:${e.message}`; hardErrors++;
        agent('error', { account: id.n, message: e.message });
      }
    }
  }
}

console.log(`\n[${KIND}] 끝 (${Math.round((Date.now() - t0) / 1000)}초)`);
console.log('번호  카드  기기  좌석  대기열(초)  결과');
for (const r of results) console.log(`${String(r.n).padStart(4)}  ${String(r.card ?? '-').padStart(4)}  ${String(r.device ?? '-').padStart(4)}  ${String(r.seats).padStart(4)}  ${String(r.queueWaitSec ?? '-').padStart(10)}  ${r.outcome ?? r.signup ?? '-'}`);
const paid = results.reduce((a, r) => a + r.seats, 0);
const blocked = results.filter((r) => String(r.outcome).startsWith('blocked')).length;
console.log(`결제 좌석 ${paid} · 차단 ${blocked} · 결정 ${decisions.length}건`);
console.log(`SUMMARY ${JSON.stringify({ kind: KIND, tag: TAG, mode: MODE, paid, blocked, results, decisions })}`);
if (MODE !== 'buy') console.log(`평가: loadtest/tools/eval_contest.sh ${TAG} <RUN_ID>`);
else console.log(`평가: loadtest/tools/eval_contest.sh ${TAG} ${RUN_ID}`);
// 모두 오류면 실패. 차단당한 것은 봇이 할 일을 한 것이라 실패가 아님
const attempted = MODE === 'signup' ? ids.length : results.filter((r) => r.outcome).length;
process.exit(attempted > 0 && hardErrors >= attempted ? 1 : 0);
