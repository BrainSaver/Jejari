// 시연용 매크로 실행기 — 사용자 화면(위쪽 도우미 줄)의 [매크로] 버튼이 부른다.
//
// 봇(botb·botc·botrotate·사재기)은 Node·Playwright 프로그램이라 브라우저나 앱(Spring) 안에서는 못 돈다. 그래서 이 실행기가
// 봇 하나를 골라 띄우고, 화면은 "시작·상태·로그·중지"만 묻는다. 두 곳에서 돈다.
//
//   PC     봇 대회 진행 서버(server.js)에 붙어 127.0.0.1:8098. 인증 없음, 이 PC·사설망 출처만 (CORS)
//   서버   macro-server.js (compose.server.yaml 프로필 demo — 발표 때만 켬). Caddy가 /api/macro만 넘김.
//          관리자 SUPERVISOR 토큰이 있어야 실행 (requireAdmin). 봇은 가벼운 것만 (allowedBots: 사재기·botrotate)
//          관리자 확인을 끈 시연 모드(MACRO_REQUIRE_ADMIN=no)도 운영 설정 demo.macro_button = Y인 동안만 누구나 (demoGate).
//          N이면 관리자 토큰이 있어야 한다. 실행기를 켜 둔 채 발표가 끝나도 아무나 봇·한도 해제를 못 쓰게 (12-02 점검)
//
//   GET  /api/macro              봇 목록·지금 실행 상태 (화면은 이 응답이 와야 버튼을 보인다)
//   POST /api/macro/start        {bot, style, runId, from, to, accounts, seats, mode, tag, fast, show, relax}
//   POST /api/macro/relax        화면 매크로 시작 전: 누른 브라우저 주소(+ 실행기 주소)의 가입·로그인 한도를 1시간 풀기
//   POST /api/macro/humans      {runId, from, to, humans} 일반 사람만 띄우기 (화면 매크로와 같은 열차를 동시에, 매크로 봇 없음)
//   POST /api/macro/ticket       서버 모드: 로그 보기 표 (EventSource는 헤더를 못 붙여서)
//   GET  /api/macro/events       실시간 로그 (SSE). 서버 모드는 ?ticket=
//   POST /api/macro/stop
//   POST /api/macro/holiday-run  사재기 시연용 명절 행사 운행 하나 만들기 (1회 4석·열차당 4석 한도가 걸리는 운행)
//
// 지키는 것
// - 봇은 한 번에 하나, 봇 대회가 돌고 있으면 시작하지 않는다
// - 공격 대상은 실행기의 BASE_URL 하나 (화면이 주소를 바꿀 수 없음)
// - 관리자 비밀번호는 화면·로그에 내보내지 않는다. 서버 모드는 비밀번호를 아예 쓰지 않고 누른 사람의 관리자 토큰으로 한다
'use strict';
const { spawn } = require('child_process');
const crypto = require('crypto');
const path = require('path');

// 사재기 봇: 폴더 봇이 아니라 연습 봇 실행기(practice/run.mjs)의 사재기 유형을 돌린다
const PRACTICE = path.resolve(__dirname, '../practice');
const HOARD = {
  big: { profile: 'botlimit', title: '한 번에 많이', what: '한 번에 좌석을 많이 잡다가 매수 제한에 걸리면 한 석씩 줄여 가며 다시 시도합니다.' },
  hold: { profile: 'bothoarder', title: '결제 없이 묶어 두기', what: '좌석을 잔뜩 선점만 하고 결제하지 않아, 결제 기한 동안 다른 사람이 못 사게 묶어 둡니다.' },
  sweep: { profile: 'botbigparty', title: '여러 명의로 쓸어 담기', what: '명의마다 매번 여러 석을 붙여 잡아 한 열차를 쓸어 담습니다.' },
};

const MACROS = {
  botb: {
    title: '흔한 예매 매크로',
    what: '브라우저 화면을 일정한 간격으로 빠르게 누릅니다. 판매가 열리는 순간 새로고침하고, 매수 제한에 걸리면 인원을 줄여 다시 시도합니다.',
    expect: '빠르고 일정한 간격 · 사람 손으로 불가능한 단계 속도',
    env: (o) => ({ COUNT: o.accounts, PARTY: o.seats, HEADLESS: o.show ? 'no' : 'yes' }),
  },
  botc: {
    title: '규칙을 아는 봇',
    what: '진짜 브라우저로 마우스 궤적을 그리고, 사람처럼 쉬며, 매수 제한을 한 번도 건드리지 않게 움직입니다.',
    expect: '조회 없이 줄 서기 · 결제 직전 확인 (잘 숨는 편)',
    env: (o) => ({ ACCOUNTS: o.accounts, SEATS: o.seats, SPREAD_MIN: o.fast ? 0 : 3, HEADLESS: o.show ? '0' : '1' }),
  },
  botrotate: {
    title: '명의 돌려막기 조직',
    what: '명의·카드·기기를 여러 벌 갖고 한 번에 한 벌씩만 꺼내 씁니다. 계정 사이에 1~2분 간격을 둬 한 무리로 안 보이게 합니다.',
    expect: '개별 규칙으로는 잘 안 걸림 — 묶음으로 봐야 보임 (가장 숨기 쉬움)',
    env: (o) => ({ ACCOUNTS: o.accounts, SEATS: o.seats, TIME_SCALE: o.fast ? '0.1' : '1' }),
  },
  hoard: {
    title: '표 쓸어 담기',
    what: '표를 한꺼번에 많이 사서 쌓아 두려는 봇입니다. 방식: 한 번에 많이 · 결제 없이 묶어 두기 · 여러 명의로 쓸어 담기.',
    expect: '매수 제한(1회·열차당·명의) · 대량 구매 · 선점만 하고 결제 안 함',
    styles: Object.fromEntries(Object.entries(HOARD).map(([k, v]) => [k, { title: v.title, what: v.what }])),
  },
};

const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?$/;
const MODES = ['all', 'signup', 'buy'];
const MAX_LINES = 400;
const TOKEN_CACHE_MS = 60_000;
const TICKET_MS = 2 * 3600_000;
const DEMO_SWITCH_CACHE_MS = 3_000;

/** 서울 날짜 YYYY-MM-DD (+n일) · 서울 지금 LocalDateTime */
const kstDate = (n = 0) => new Date(Date.now() + 9 * 3600_000 + n * 86400_000).toISOString().slice(0, 10);
const kstNow = () => new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 19);

function create({ discoverBots, nodePath, killTree, readEnv, contestRunning, BASE_URL, WIN, requireAdmin = false, allowedBots = null, demoGate = false }) {
  let current = null; // {bot, title, tag, runId, mode, accounts, seats, humans, startedAt, endedAt, code, stopped, compare}
  let kids = [];        // 지금 띄운 프로세스: 매크로 하나 + (고르면) 일반 사람 무리 하나
  const alive = () => kids.some((k) => k.code === null);
  let starting = false; // 한도 해제를 기다리는 사이 두 번 눌러 두 개가 뜨지 않게
  let making = false;
  const lines = [];
  const clients = new Set();
  const verified = new Map(); // 토큰 해시 → {role, until}
  const tickets = new Map();  // 로그 보기 표 → 만료 시각

  const allowed = (name) => !allowedBots || allowedBots.includes(name);

  function emit(ev) {
    const data = `data: ${JSON.stringify(ev)}\n\n`;
    for (const c of clients) c.write(data);
  }
  function say(line) {
    const text = String(line).replace(/\r/g, '');
    if (!text.trim()) return;
    lines.push(text);
    if (lines.length > MAX_LINES) lines.shift();
    emit({ type: 'log', line: text });
  }
  function state() {
    const bots = discoverBots().filter((b) => MACROS[b.name] && allowed(b.name)).map((b) => ({
      name: b.name, owner: b.owner, ok: b.ok, problem: b.problem, needs: b.needs, ...MACROS[b.name], env: undefined,
    }));
    if (allowed('hoard')) bots.push({ name: 'hoard', owner: '연습 봇', ok: true, problem: '', needs: [], ...MACROS.hoard, maxSeats: 9 });
    return { baseUrl: BASE_URL, bots, running: alive() || starting, current, contestRunning: contestRunning(), needLogin: requireAdmin };
  }

  // ── 관리자 ──────────────────────────────────────────────────────
  /** 서버 모드: 앱에 그 토큰으로 관리자 API를 불러 보고(서명·만료는 앱이 확인), 역할이 SUPERVISOR인지 본다 */
  async function verify(token) {
    if (!token) return false;
    const key = crypto.createHash('sha256').update(token).digest('hex');
    const hit = verified.get(key);
    if (hit && hit.until > Date.now()) return hit.role === 'SUPERVISOR';
    let role = null;
    try {
      const r = await fetch(`${BASE_URL}/api/v1/admin/policies`, { headers: { Authorization: `Bearer ${token}` } });
      if (r.ok) {
        const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
        role = claims.adm || null;
      }
    } catch { /* 앱이 응답하지 않으면 실패 */ }
    verified.set(key, { role, until: Date.now() + TOKEN_CACHE_MS });
    return role === 'SUPERVISOR';
  }

  /**
   * 시연 스위치: 앱의 공개 설정(GET /api/v1/demo/config, 운영 설정 demo.macro_button)이 켜져 있는가.
   * 관리자 확인을 끈 서버 모드(demoGate)에서 POST를 받을지 정한다. 앱이 응답하지 않거나 이상하면 꺼진 것으로 본다
   */
  let demoSwitch = { on: false, until: 0 };
  async function demoOn() {
    if (demoSwitch.until > Date.now()) return demoSwitch.on;
    let on = false;
    try {
      const r = await fetch(`${BASE_URL}/api/v1/demo/config`, { headers: { Accept: 'application/json' } });
      if (r.ok) on = (await r.json())?.macroButton === true;
    } catch { /* 앱이 응답하지 않으면 끔 */ }
    demoSwitch = { on, until: Date.now() + DEMO_SWITCH_CACHE_MS };
    return on;
  }

  /** 관리자 API를 부를 토큰: 누른 사람의 토큰, 없으면(PC 모드) .env의 처음 관리자 계정으로 로그인 */
  async function adminToken(given) {
    if (given) return given;
    const env = readEnv();
    const id = env.JEJARI_ADMIN_BOOTSTRAP_ID || process.env.JEJARI_ADMIN_BOOTSTRAP_ID;
    const pw = env.JEJARI_ADMIN_BOOTSTRAP_PASSWORD || process.env.JEJARI_ADMIN_BOOTSTRAP_PASSWORD;
    if (!id || !pw) throw new Error('.env에 관리자 계정(JEJARI_ADMIN_BOOTSTRAP_ID/_PASSWORD)이 없습니다');
    const l = await fetch(`${BASE_URL}/api/v1/admin/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ loginId: id, password: pw }),
    });
    if (!l.ok) throw new Error(`관리자 로그인 ${l.status}`);
    return (await l.json()).accessToken;
  }

  async function admin(token, method, p, body) {
    const r = await fetch(BASE_URL + p, {
      method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const t = await r.text();
    let j = null;
    try { j = t ? JSON.parse(t) : null; } catch { /* 본문 없음 */ }
    if (!r.ok) throw new Error(`${method} ${p} → ${r.status} ${j?.message || ''}`.trim());
    return j;
  }

  /** 가입·로그인 한도를 봇이 들어오는 주소만 1시간 풀기 (day.sh relax_start와 같음). 실패해도 매크로는 시작한다 */
  async function relax(given, viewerIp = null) {
    try {
      const token = await adminToken(given);
      const local = /:\/\/(localhost|127\.0\.0\.1|\[::1\])/.test(BASE_URL);
      // viewerIp: 화면 매크로를 누른 브라우저의 주소 (화면 매크로는 그 브라우저에서 가입한다)
      for (const ip of local ? ['', '127.0.0.1', '0:0:0:0:0:0:0:1'] : ['', ...(viewerIp ? [viewerIp] : [])]) {
        await admin(token, 'POST', '/api/v1/admin/auth-relax', { hours: 1, reason: 'demo macro, auto off in 1h', ip });
      }
      say('가입·로그인 한도를 봇 주소만 1시간 풀었습니다 (시간이 지나면 저절로 평소 한도)');
    } catch (e) {
      say(`한도 해제 건너뜀: ${e.message}`);
    }
  }

  /**
   * 사재기 시연용 명절 행사 운행. 일반 운행은 상시 한도(1회 9석·열차당 10석)라 사재기가 잘 안 막힌다.
   * 봇 대회의 setup.sh와 같은 순서(행사 → 운행 → 판매 열기)를 관리자 API로 바로 한다. 열차 1, 오늘 + 70일부터 빈 날
   */
  async function holidayRun(given) {
    if (making) throw new Error('명절 운행을 만드는 중입니다');
    making = true;
    try {
      const token = await adminToken(given);
      say('사재기 시연용 명절 행사 운행 만드는 중…');
      const TRAIN = 1;
      let days = 70;
      let date = kstDate(days);
      for (let i = 0; i < 30; i++) {
        const exist = await admin(token, 'GET', `/api/v1/admin/runs?from=${date}&to=${date}&trainId=${TRAIN}`);
        if (!exist?.length) break;
        days += 1;
        date = kstDate(days);
      }
      const stamp = new Date().toISOString().replace(/\D/g, '').slice(2, 12);
      const ev = await admin(token, 'POST', '/api/v1/admin/sale-events',
        { name: `demo-hoard-${stamp}`, holidayFrom: date, holidayTo: date, saleOpenAt: kstNow(), status: 'OPEN' });
      const bulk = await admin(token, 'POST', '/api/v1/admin/runs', { trainId: TRAIN, from: date, to: date, saleEventId: ev.saleEventId });
      const runId = bulk?.created?.[0];
      if (!runId) throw new Error(`운행이 만들어지지 않았습니다 (${date})`);
      let run = await admin(token, 'GET', `/api/v1/admin/runs/${runId}`);
      if (run.status === 'SCHEDULED') run = await admin(token, 'POST', `/api/v1/admin/runs/${runId}/open`, {});
      if (run.status !== 'ON_SALE') throw new Error(`판매 중이 아닙니다 (${run.status})`);
      say(`명절 행사 운행 ${runId} (행사 ${ev.saleEventId}, ${date}) — 1회 4석 · 열차당 4석 · 명절 8석 한도`);
      return { runId, saleEventId: ev.saleEventId, runDate: date };
    } catch (e) {
      say(`명절 운행을 만들지 못했습니다: ${e.message}`);
      throw e;
    } finally {
      making = false;
    }
  }

  // ── 실행 ────────────────────────────────────────────────────────
  async function start(b, token) {
    if (alive() || starting) throw new Error('매크로가 이미 돌고 있습니다. 먼저 멈추세요');
    if (contestRunning()) throw new Error('봇 대회가 진행 중이라 매크로를 시작하지 않습니다');
    if (!allowed(b.bot)) throw new Error(`이 서버에서는 ${b.bot}를 돌리지 않습니다`);
    const hoard = b.bot === 'hoard' ? HOARD[b.style] || HOARD.big : null;
    const bot = hoard
      ? { name: 'hoard', ok: true, dir: PRACTICE, cmd: ['node', 'run.mjs'], env: {} }
      : discoverBots().find((x) => x.name === b.bot && MACROS[x.name]);
    if (!bot) throw new Error('botb · botc · botrotate · 사재기 중에서 고르세요');
    if (!bot.ok) throw new Error(`${bot.name}를 돌릴 수 없습니다: ${bot.problem}`);
    const mode = MODES.includes(b.mode) ? b.mode : 'all';
    const runId = Number(b.runId);
    if (mode !== 'signup' && !(Number.isInteger(runId) && runId > 0)) throw new Error('열차(운행)를 고르세요');
    const tag = String(b.tag || '').trim();
    if (!/^[a-z0-9]{1,7}$/.test(tag)) throw new Error('태그는 영문 소문자·숫자 1~7자');
    const station = (s, d) => (/^[0-9A-Za-z]{1,20}$/.test(String(s || '')) ? String(s) : d);
    const o = {
      accounts: Math.min(6, Math.max(1, Number(b.accounts) || 3)),
      seats: Math.min(hoard ? 9 : 4, Math.max(1, Number(b.seats) || 2)),
      fast: b.fast !== false, show: !!b.show && !requireAdmin, // 서버에는 화면이 없다
      humans: mode === 'signup' ? 0 : Math.min(30, Math.max(0, Math.floor(Number(b.humans) || 0))),
    };
    lines.length = 0;
    current = { bot: bot.name, title: MACROS[bot.name].title + (hoard ? ` · ${hoard.title}` : ''), tag, runId: runId || null, mode,
      accounts: o.accounts, seats: o.seats, humans: o.humans, startedAt: new Date().toISOString(), endedAt: null, code: null,
      stopped: false, compare: null };
    // 봇이 뜨기 전(한도 해제 중)에도 "실행 중"으로 보이게. 전에는 여기서 running=false가 나가 화면이 끝남(null)으로 남았다 (12-01 서버)
    starting = true;
    emit({ type: 'state', state: state() });
    say(`${bot.name} (${current.title}) 시작 — 태그 ${tag} · 운행 ${runId || '-'} · 명의 ${o.accounts} × ${o.seats}석 · ${mode}${o.fast ? ' · 시연용 빠르게' : ''}`
      + (o.humans ? ` · 일반 사람 ${o.humans}명이 같은 열차를 동시에` : ''));
    try {
      if (b.relax) await relax(token);
    } catch (e) {
      starting = false;
      throw e;
    }

    const env = {
      ...process.env, ...bot.env,
      ...(hoard ? { PROFILES: hoard.profile, ACCOUNTS: o.accounts, PARTY: o.seats, HUMANS: 0, VERBOSE: 1 } : MACROS[bot.name].env(o)),
      BASE_URL, RUN_ID: runId ? String(runId) : '', TAG: tag, MODE: mode,
      FROM: station(b.from, '3900023'), TO: station(b.to, '3900114'),
      NODE_PATH: nodePath(discoverBots()), MSYS_NO_PATHCONV: '1',
    };
    for (const k of Object.keys(env)) env[k] = String(env[k]);
    if (hoard) env.SUMMARY_JSON = '1';
    kids = [];
    const [cmd, ...args] = bot.cmd;
    launch('macro', cmd, args, bot.dir, env, '');

    if (o.humans) launchHumans(o.humans, runId, tag, env.FROM, env.TO, env.NODE_PATH);
    starting = false;
    emit({ type: 'state', state: state() });
  }

  /**
   * 일반 사람 무리: 연습 실행기의 사람 유형 (사람처럼 둘러보고 쉬고, 화면 녹화도 보냄). 같은 열차를 매크로와 동시에.
   * 혼자 1석(humansolo)·가족 2~4석(humanparty)을 조금 섞고 나머지는 기본 사람(human). 태그는 매크로와 따로 (끝에 h)
   */
  function launchHumans(n, runId, tag, from, to, nodePathValue) {
    const k = Math.min(6, Math.floor(n / 4));
    const henv = {
      ...process.env, BASE_URL, RUN_ID: String(runId), TAG: tag.slice(0, 6) + 'h', MODE: 'all',
      FROM: from, TO: to, HUMANS: String(n - 2 * k), ACCOUNTS: String(Math.max(1, k)),
      PROFILES: k ? 'human,humansolo,humanparty' : 'human', SUMMARY_JSON: '1', NODE_PATH: nodePathValue, MSYS_NO_PATHCONV: '1',
    };
    launch('humans', 'node', ['run.mjs'], PRACTICE, henv, '[사람] ');
  }

  /**
   * 일반 사람만 (화면 매크로와 같이, 12-01). 화면 매크로는 이 탭이 직접 예매하므로 실행기는 사람 무리만 같은 열차에 띄운다.
   * 사람이 산 표는 그대로 둔다 (실제 서비스처럼 사람과 매크로가 좌석을 나눠 가지는 장면)
   */
  async function startHumans(b, token) {
    if (alive() || starting) throw new Error('매크로나 일반 사람이 이미 돌고 있습니다. 먼저 멈추세요');
    if (contestRunning()) throw new Error('봇 대회가 진행 중이라 시작하지 않습니다');
    const runId = Number(b.runId);
    if (!(Number.isInteger(runId) && runId > 0)) throw new Error('열차(운행)를 고르세요');
    const humans = Math.min(30, Math.max(1, Math.floor(Number(b.humans) || 0)));
    const station = (s, d) => (/^[0-9A-Za-z]{1,20}$/.test(String(s || '')) ? String(s) : d);
    const tag = 's' + Date.now().toString(36).slice(-6);
    lines.length = 0;
    current = { bot: 'humans', title: '일반 사람 (화면 매크로와 같이)', tag, runId, mode: 'all', accounts: 0, seats: 0, humans,
      startedAt: new Date().toISOString(), endedAt: null, code: null, stopped: false, compare: null };
    starting = true;
    emit({ type: 'state', state: state() });
    say(`일반 사람 ${humans}명이 운행 ${runId}을(를) 화면 매크로와 동시에 예매 — 태그 ${tag.slice(0, 6)}h`);
    await relax(token); // 사람도 가입부터 한다 (가입 한도 IP당 시간당 10)
    kids = [];
    launchHumans(humans, runId, tag, station(b.from, '3900023'), station(b.to, '3900114'), nodePath(discoverBots()));
    starting = false;
    emit({ type: 'state', state: state() });
  }

  /** 프로세스 하나를 띄우고 줄마다 로그. 모두 끝나면 정리·비교 */
  function launch(name, cmd, args, cwd, env, prefix) {
    const k = { name, child: null, out: '', code: null };
    kids.push(k);
    const p = spawn(cmd, args, { cwd, env, detached: !WIN, windowsHide: true });
    k.child = p;
    let buf = '';
    const onData = (chunk) => {
      const text = chunk.toString('utf8');
      k.out += text;
      buf += text;
      const parts = buf.split('\n');
      buf = parts.pop();
      for (const l of parts) if (!l.startsWith('SUMMARY_PRACTICE ')) say(prefix + l);
    };
    p.stdout.on('data', onData);
    p.stderr.on('data', onData);
    p.on('error', (e) => say(`${prefix}실행 실패: ${e.message}`));
    const limit = setTimeout(() => { say(`${prefix}30분이 지나 멈춥니다`); killTree(p); }, 30 * 60000);
    p.on('close', (code) => {
      clearTimeout(limit);
      if (buf.trim() && !buf.startsWith('SUMMARY_PRACTICE ')) say(prefix + buf);
      k.code = code ?? -1;
      if (!alive()) {
        finish();
      } else {
        // 하나만 끝남 (보통 매크로가 먼저, 사람은 생각하며 천천히). 화면에 "아직 진행 중"을 알린다
        say(name === 'macro' ? '매크로는 끝났고 일반 사람들이 아직 예매 중입니다…' : '일반 사람들은 끝났고 매크로가 아직 돌고 있습니다…');
        emit({ type: 'state', state: state() });
      }
    });
  }

  /** 매크로가 산 좌석 수 (봇마다 끝 줄 모양이 다름) */
  function macroSeats(out) {
    const practice = out.match(/^SUMMARY_PRACTICE (.*)$/m);
    if (practice) return JSON.parse(practice[1]).reduce((a, r) => a + r.seats, 0);
    const m = out.match(/결제 좌석 (\d+)/) || out.match(/합계 (\d+)석/) || out.match(/확보 (\d+)석/);
    return m ? Number(m[1]) : null;
  }

  function finish() {
    const m = kids.find((k) => k.name === 'macro');
    const h = kids.find((k) => k.name === 'humans');
    current.endedAt = new Date().toISOString();
    current.code = m ? m.code : h ? h.code : -1;
    let humans = null;
    const hs = h && h.out.match(/^SUMMARY_PRACTICE (.*)$/m);
    if (hs) {
      const rows = JSON.parse(hs[1]);
      humans = { people: rows.reduce((a, r) => a + r.accounts, 0), got: rows.reduce((a, r) => a + r.got, 0), seats: rows.reduce((a, r) => a + r.seats, 0) };
    }
    const seats = m ? macroSeats(m.out) : null;
    // 사람만 띄운 실행(화면 매크로와 같이)은 매크로 줄이 없다 — 매크로 결과는 화면 매크로 패널에
    current.compare = { macro: m ? { title: current.title, accounts: current.accounts, tried: current.accounts * current.seats, seats } : null, humans };
    say(current.stopped ? '멈췄습니다' : current.code === 0 ? '끝났습니다' : `끝났습니다 (종료 코드 ${current.code})`);
    if (humans || seats != null) {
      say('── 결과 비교 ──');
      if (m) say(`매크로 ${current.title}: 명의 ${current.accounts}개로 ${current.accounts * current.seats}석 노림 → ${seats ?? '?'}석`);
      if (humans) say(`일반 사람 ${humans.people}명: ${humans.got}명이 표를 받음 · ${humans.seats}석`);
    }
    say(`결과 보기: 관리자 화면 위험 사용자(A-05)·케이스(A-06), 또는 loadtest/tools/eval_contest.sh ${current.tag} ${current.runId || '<운행>'}`);
    emit({ type: 'state', state: state() });
  }

  function stop() {
    if (!alive()) return;
    current.stopped = true;
    say('멈추는 중…');
    for (const k of kids) if (k.code === null) killTree(k.child);
  }

  // ── HTTP ───────────────────────────────────────────────────────
  function cors(req, res) {
    if (requireAdmin) return true; // 서버 모드는 같은 주소(Caddy 뒤)에서만 부른다. CORS 헤더를 내보내지 않는다
    const origin = req.headers.origin;
    // 같은 주소에서 연 화면(공용 서버에서 Caddy 뒤)은 관리자 확인을 꺼도(MACRO_REQUIRE_ADMIN=no) 통과.
    // 브라우저는 POST에 Origin을 붙이므로, 이게 없으면 버튼은 보이는데 시작이 403이었다 (12-01). CORS 헤더는 필요 없음
    if (origin && req.headers.host) {
      try {
        if (new URL(origin).host === req.headers.host) return true;
      } catch { /* 이상한 Origin은 아래 규칙으로 */ }
    }
    if (origin && LOCAL_ORIGIN.test(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      // 같은 와이파이의 사설 IP 화면에서 부를 때 Chrome의 사설망 접근 사전 확인에 답한다
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
      return true;
    }
    return !origin; // 출처 없는 요청(curl 등)은 그대로 둔다
  }

  /** /api/macro… 요청이면 처리하고 true */
  async function handle(req, res, url, body, json) {
    if (!url.pathname.startsWith('/api/macro')) return false;
    const allowedOrigin = cors(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(allowedOrigin ? 204 : 403);
      res.end();
      return true;
    }
    if (!allowedOrigin) {
      json(res, 403, { error: '이 PC·사설망 주소의 화면에서만 부를 수 있습니다' });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/macro') {
      json(res, 200, state());
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/macro/events') {
      if (requireAdmin) {
        const until = tickets.get(String(url.searchParams.get('ticket') || ''));
        if (!until || until < Date.now()) {
          json(res, 401, { error: '로그 보기 표가 없거나 지났습니다' });
          return true;
        }
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write(`data: ${JSON.stringify({ type: 'state', state: state() })}\n\n`);
      for (const l of lines) res.write(`data: ${JSON.stringify({ type: 'log', line: l })}\n\n`);
      clients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 15000);
      req.on('close', () => { clearInterval(ping); clients.delete(res); });
      return true;
    }
    if (req.method !== 'POST') {
      json(res, 404, { error: '없는 주소' });
      return true;
    }
    // 여기부터는 무언가를 바꾸는 요청. 서버 모드는 관리자(SUPERVISOR)만
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '') || null;
    if (requireAdmin && !(await verify(token))) {
      json(res, 401, { error: '관리자(SUPERVISOR) 로그인이 필요합니다' });
      return true;
    }
    // 관리자 확인을 끈 시연 모드: 시연 스위치가 켜진 동안만 누구나. 꺼져 있으면 관리자만 (멈추기는 언제나 받음)
    if (demoGate && url.pathname !== '/api/macro/stop' && !(await demoOn()) && !(await verify(token))) {
      json(res, 403, { error: '시연 스위치(운영 설정 demo.macro_button)가 꺼져 있습니다. 관리자(SUPERVISOR) 로그인이 필요합니다' });
      return true;
    }
    const given = requireAdmin ? token : null;
    try {
      if (url.pathname === '/api/macro/ticket') {
        const t = crypto.randomBytes(18).toString('base64url');
        tickets.set(t, Date.now() + TICKET_MS);
        for (const [k, until] of tickets) if (until < Date.now()) tickets.delete(k);
        json(res, 200, { ticket: t });
      } else if (url.pathname === '/api/macro/start') {
        await start(await body(req), given);
        json(res, 200, { ok: true, state: state() });
      } else if (url.pathname === '/api/macro/relax') {
        // 화면 매크로 시작 전: 누른 브라우저 주소의 가입·로그인 한도를 1시간 풀기 (매크로가 실행마다 새 계정을 만들어서).
        // 서버는 Caddy 뒤라 X-Forwarded-For의 마지막 값이 Caddy가 붙인 실제 주소
        const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean).pop();
        const ip = /^[0-9a-fA-F:.]{3,45}$/.test(xff || '') ? xff : null;
        await relax(given, ip);
        json(res, 200, { ok: true });
      } else if (url.pathname === '/api/macro/humans') {
        await startHumans(await body(req), given);
        json(res, 200, { ok: true, state: state() });
      } else if (url.pathname === '/api/macro/holiday-run') {
        json(res, 200, await holidayRun(given));
      } else if (url.pathname === '/api/macro/stop') {
        stop();
        json(res, 200, { ok: true });
      } else {
        json(res, 404, { error: '없는 주소' });
      }
    } catch (e) {
      json(res, 400, { error: e.message });
    }
    return true;
  }

  return { handle, stop, running: () => alive() };
}

module.exports = { create, MACROS };
