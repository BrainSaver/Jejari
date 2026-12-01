// 시연용 매크로 실행기 — 사용자 화면(위쪽 도우미 줄)의 [매크로] 버튼이 부른다.
//
// 봇(botb·botc·botrotate)은 Node·Playwright 프로그램이라 브라우저나 앱(Spring) 안에서는 못 돈다. 그래서 이 PC의 진행 서버
// (server.js, 127.0.0.1 전용)가 봇 하나를 골라 띄우고, 화면은 이 서버에 "시작·상태·로그·중지"만 묻는다.
//
//   GET  /api/macro          봇 목록·지금 실행 상태 (화면은 이 응답이 와야 버튼을 보인다)
//   POST /api/macro/start    {bot, runId, from, to, accounts, seats, mode, tag, fast, show, relax}
//   GET  /api/macro/events   실시간 로그 (SSE)
//   POST /api/macro/stop
//   POST /api/macro/holiday-run  사재기 시연용 명절 행사 운행 하나 만들기 (setup.sh, 1회 4석·열차당 4석 한도가 걸리는 운행)
//
// 지키는 것
// - 화면 쪽 출처는 이 PC·사설망 주소만 받는다 (CORS). 서버 자체도 127.0.0.1에서만 열린다
// - 봇은 한 번에 하나, 대회가 돌고 있으면 시작하지 않는다
// - 공격 대상은 진행 서버의 BASE_URL 하나 (화면이 주소를 바꿀 수 없음). 기본 http://localhost:8080
// - 관리자 비밀번호는 .env에서 읽어 한도 해제 요청에만 쓰고 화면·로그에 내보내지 않는다
'use strict';
const { spawn } = require('child_process');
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
};

MACROS.hoard = {
  title: '표 쓸어 담기',
  what: '표를 한꺼번에 많이 사서 쌓아 두려는 봇입니다. 방식: 한 번에 많이 · 결제 없이 묶어 두기 · 여러 명의로 쓸어 담기.',
  expect: '매수 제한(1회·열차당·명의) · 대량 구매 · 선점만 하고 결제 안 함',
  styles: Object.fromEntries(Object.entries(HOARD).map(([k, v]) => [k, { title: v.title, what: v.what }])),
};

const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?$/;
const MODES = ['all', 'signup', 'buy'];
const MAX_LINES = 400;

function create({ discoverBots, nodePath, killTree, readEnv, contestRunning, BASE_URL, WIN }) {
  let current = null; // {bot, tag, runId, mode, startedAt, endedAt, code, stopped}
  let child = null;
  let starting = false; // 한도 해제를 기다리는 사이 두 번 눌러 두 개가 뜨지 않게
  const lines = [];
  const clients = new Set();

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
    const bots = discoverBots().filter((b) => MACROS[b.name]).map((b) => ({
      name: b.name, owner: b.owner, ok: b.ok, problem: b.problem, needs: b.needs, ...MACROS[b.name], env: undefined,
    }));
    bots.push({ name: 'hoard', owner: '연습 봇', ok: true, problem: '', needs: [], ...MACROS.hoard, maxSeats: 9 });
    return { baseUrl: BASE_URL, bots, running: !!child || starting, current, contestRunning: contestRunning() };
  }

  /** 가입·로그인 한도를 이 PC만 1시간 풀기 (day.sh relax_start와 같음). 실패해도 매크로는 시작한다 */
  /** .env의 처음 관리자 계정 (없으면 진행 서버를 띄운 셸의 환경 변수) */
  function admin() {
    const env = readEnv();
    return {
      id: env.JEJARI_ADMIN_BOOTSTRAP_ID || process.env.JEJARI_ADMIN_BOOTSTRAP_ID,
      pw: env.JEJARI_ADMIN_BOOTSTRAP_PASSWORD || process.env.JEJARI_ADMIN_BOOTSTRAP_PASSWORD,
    };
  }

  async function relax() {
    const { id, pw } = admin();
    if (!id || !pw) return say('한도 해제 건너뜀: .env에 관리자 계정(JEJARI_ADMIN_BOOTSTRAP_ID/_PASSWORD)이 없습니다');
    try {
      const l = await fetch(`${BASE_URL}/api/v1/admin/auth/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ loginId: id, password: pw }),
      });
      if (!l.ok) return say(`한도 해제 건너뜀: 관리자 로그인 ${l.status}`);
      const token = (await l.json()).accessToken;
      const local = /:\/\/(localhost|127\.0\.0\.1|\[::1\])/.test(BASE_URL);
      for (const ip of local ? ['', '127.0.0.1', '0:0:0:0:0:0:0:1'] : ['']) {
        await fetch(`${BASE_URL}/api/v1/admin/auth-relax`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ hours: 1, reason: 'demo macro, auto off in 1h', ip }),
        });
      }
      say('가입·로그인 한도를 이 PC만 1시간 풀었습니다 (시간이 지나면 저절로 평소 한도)');
    } catch (e) {
      say(`한도 해제 실패: ${e.message}`);
    }
  }

  async function start(b) {
    if (child || starting) throw new Error('매크로가 이미 돌고 있습니다. 먼저 멈추세요');
    if (contestRunning()) throw new Error('봇 대회가 진행 중이라 매크로를 시작하지 않습니다');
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
      fast: b.fast !== false, show: !!b.show,
    };
    lines.length = 0;
    current = { bot: bot.name, title: MACROS[bot.name].title + (hoard ? ` · ${hoard.title}` : ''), tag, runId: runId || null, mode, accounts: o.accounts, seats: o.seats,
      startedAt: new Date().toISOString(), endedAt: null, code: null, stopped: false };
    emit({ type: 'state', state: state() });
    say(`${bot.name} (${current.title}) 시작 — 태그 ${tag} · 운행 ${runId || '-'} · 명의 ${o.accounts} × ${o.seats}석 · ${mode}${o.fast ? ' · 시연용 빠르게' : ''}`);
    starting = true;
    try {
      if (b.relax) await relax();
    } finally {
      starting = false;
    }

    const env = {
      ...process.env, ...bot.env,
      ...(hoard ? { PROFILES: hoard.profile, ACCOUNTS: o.accounts, PARTY: o.seats, HUMANS: 0, VERBOSE: 1 } : MACROS[bot.name].env(o)),
      BASE_URL, RUN_ID: runId ? String(runId) : '', TAG: tag, MODE: mode,
      FROM: station(b.from, '3900023'), TO: station(b.to, '3900114'),
      NODE_PATH: nodePath(discoverBots()), MSYS_NO_PATHCONV: '1',
    };
    for (const k of Object.keys(env)) env[k] = String(env[k]);
    const [cmd, ...args] = bot.cmd;
    child = spawn(cmd, args, { cwd: bot.dir, env, detached: !WIN, windowsHide: true });
    let buf = '';
    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      const parts = buf.split('\n');
      buf = parts.pop();
      for (const l of parts) say(l);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (e) => say(`실행 실패: ${e.message}`));
    const limit = setTimeout(() => { say('30분이 지나 멈춥니다'); killTree(child); }, 30 * 60000);
    child.on('close', (code) => {
      clearTimeout(limit);
      if (buf.trim()) say(buf);
      current.endedAt = new Date().toISOString();
      current.code = code ?? -1;
      say(current.stopped ? '멈췄습니다' : code === 0 ? '끝났습니다' : `끝났습니다 (종료 코드 ${code})`);
      say(`결과 보기: 관리자 화면 위험 사용자(A-05)·케이스(A-06), 또는 loadtest/tools/eval_contest.sh ${tag} ${current.runId || '<운행>'}`);
      child = null;
      emit({ type: 'state', state: state() });
    });
  }

  /**
   * 사재기 시연용 명절 행사 운행. 일반 운행은 상시 한도(1회 9석·열차당 10석)라 사재기가 잘 안 막힌다.
   * 봇 대회와 같은 setup.sh로 행사(1회 4·열차당 4·명절 8) + 운행 하나를 만들고 바로 판매를 연다
   */
  let making = false;
  function holidayRun() {
    const { id, pw } = admin();
    if (!id || !pw) return Promise.reject(new Error('.env에 관리자 계정(JEJARI_ADMIN_BOOTSTRAP_ID/_PASSWORD)이 없어 명절 운행을 만들 수 없습니다'));
    if (making) return Promise.reject(new Error('명절 운행을 만드는 중입니다'));
    making = true;
    say('사재기 시연용 명절 행사 운행 만드는 중…');
    const stamp = new Date().toISOString().replace(/\D/g, '').slice(2, 12);
    return new Promise((resolve, reject) => {
      const p = spawn('bash', ['setup.sh', BASE_URL], {
        cwd: require('path').resolve(__dirname, '..'), windowsHide: true,
        env: { ...process.env, ADMIN_ID: id, ADMIN_PW: pw, NAME: `demo-hoard-${stamp}`, MSYS_NO_PATHCONV: '1' },
      });
      let out = '';
      p.stdout.on('data', (c) => { out += c; });
      p.stderr.on('data', (c) => { out += c; });
      p.on('error', (e) => { making = false; reject(e); });
      p.on('close', (code) => {
        making = false;
        const m = out.match(/대회 운행 ID = (\d+)\s+\(행사 (\d+), (\d{4}-\d{2}-\d{2})\)/);
        if (code !== 0 || !m) {
          const why = out.split('\n').filter((l) => /실패|필요|없습니다/.test(l)).slice(-1)[0] || `setup.sh 종료 코드 ${code}`;
          say(`명절 운행을 만들지 못했습니다: ${why}`);
          return reject(new Error(why));
        }
        say(`명절 행사 운행 ${m[1]} (행사 ${m[2]}, ${m[3]}) — 1회 4석 · 열차당 4석 · 명절 8석 한도`);
        resolve({ runId: Number(m[1]), saleEventId: Number(m[2]), runDate: m[3] });
      });
    });
  }

  function stop() {
    if (!child) return;
    current.stopped = true;
    say('멈추는 중…');
    killTree(child);
  }

  function cors(req, res) {
    const origin = req.headers.origin;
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
    const allowed = cors(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(allowed ? 204 : 403);
      res.end();
      return true;
    }
    if (!allowed) {
      json(res, 403, { error: '이 PC·사설망 주소의 화면에서만 부를 수 있습니다' });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/macro') {
      json(res, 200, state());
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/macro/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(`data: ${JSON.stringify({ type: 'state', state: state() })}\n\n`);
      for (const l of lines) res.write(`data: ${JSON.stringify({ type: 'log', line: l })}\n\n`);
      clients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 15000);
      req.on('close', () => { clearInterval(ping); clients.delete(res); });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/macro/start') {
      try {
        await start(await body(req));
        json(res, 200, { ok: true, state: state() });
      } catch (e) {
        json(res, 400, { error: e.message });
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/macro/holiday-run') {
      try {
        json(res, 200, await holidayRun());
      } catch (e) {
        json(res, 400, { error: e.message });
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/macro/stop') {
      stop();
      json(res, 200, { ok: true });
      return true;
    }
    json(res, 404, { error: '없는 주소' });
    return true;
  }

  return { handle, stop, running: () => !!child };
}

module.exports = { create, MACROS };
