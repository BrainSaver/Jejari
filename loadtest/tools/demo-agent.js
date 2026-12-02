// 빅데이터 시연 실행기 — 관리자 화면(A-14 빅데이터 시연)의 버튼이 이 PC에서 k6 접속 몰림 시험을 대신 돌린다.
//
// 왜 필요한가: 브라우저는 보안상 PC의 명령을 실행할 수 없다. 영상에 터미널이 나오지 않게, 이 작은 서버가
// 127.0.0.1에서만 기다리다가 화면이 보낸 값으로 정해진 명령(loadtest/tools/server_perf.sh accounts · run)만 돌린다.
//
//   켜기  loadtest/tools/demo-agent.cmd 더블클릭 (창 없이 뒤에서 뜸)  또는  node loadtest/tools/demo-agent.js
//   끄기  화면의 [실행기 끄기]  또는  이 프로세스 종료
//
// 지키는 것
// - 127.0.0.1에서만 연다 (다른 PC에서 닿지 않음)
// - 허락한 화면 주소(Origin)에서 온 요청만 받는다 (공용 서버 주소 + 이 PC 개발 화면). 다른 사이트는 CORS에서 막힘
// - 임의 명령을 받지 않는다. 숫자·태그는 정해진 범위·형식만, 실행하는 것은 server_perf.sh의 accounts·run 두 가지뿐
// - 한 번에 하나만 돈다
//
// 환경 변수: DEMO_AGENT_PORT(8097) · DEMO_ORIGINS(쉼표, 추가로 허락할 화면 주소) · DEMO_BASH(bash 경로) ·
//            DEMO_BASE_URL(개발 화면 localhost에서 눌렀을 때 k6가 쏠 서버, 기본 https://jejari.duckdns.org)
// 의존성 없음 (Node 기본 모듈만)
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

const PORT = Number(process.env.DEMO_AGENT_PORT || 8097);
const ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = 'loadtest/tools/server_perf.sh';
const DEV_BASE = (process.env.DEMO_BASE_URL || 'https://jejari.duckdns.org').replace(/\/+$/, '');
const ORIGINS = new Set(['https://jejari.duckdns.org', ...(process.env.DEMO_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean)]);
const DEV_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1):\d{2,5}$/;
const VERSION = 1;

// 화면 게이지와 같은 한도 (A-14). 사람 수 상한은 이 PC에서 실측한 값 (공용서버-부하시험-결과.md B: 300명 버팀)
const LIMITS = { users: [1, 300], spread: [0, 300], maxWait: [10, 600] };

function findBash() {
  if (process.env.DEMO_BASH) return process.env.DEMO_BASH;
  if (process.platform !== 'win32') return 'bash';
  // WSL의 C:\Windows\System32\bash.exe는 쓰지 않는다 (경로·k6가 다름). Git Bash를 찾는다
  const cands = [
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Git', 'bin', 'bash.exe'),
  ];
  return cands.find((p) => p && fs.existsSync(p)) || null;
}
const BASH = findBash();

// ------------------------------------------------------------ 실행 상태

let job = null; // {id, step, args, child, startedAt, endedAt, code, lines[], progress, summary[]}
let seq = 0;
const MAX_LINES = 400;

function publicJob() {
  if (!job) return null;
  const { child, ...rest } = job;
  return { ...rest, running: !!child, lines: job.lines.slice(-120) };
}

function push(line) {
  // k6 진행 표시줄의 색·커서 제어 문자를 뺀다
  const s = line.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '').trimEnd();
  if (!s) return;
  job.lines.push(s);
  if (job.lines.length > MAX_LINES) job.lines.splice(0, job.lines.length - MAX_LINES);
  // 예: "running (12.0s), 287/300 VUs, 41 complete and 0 interrupted iterations" (1분 넘으면 "1m02.0s")
  const m = s.match(/running \((?:(\d+)m)?([\d.]+)s\), (\d+)\/(\d+) VUs, (\d+) complete/);
  if (m) job.progress = { sec: Number(m[1] || 0) * 60 + Number(m[2]), active: Number(m[3]), vus: Number(m[4]), done: Number(m[5]) };
  // k6 스크립트 오류 (사전 점검 실패·가입 제한 등). server_perf.sh는 끝까지 0으로 끝나므로 여기서 실패를 잡는다
  const err = s.match(/level=error msg="(?:Error: )?(.+?)(?:\\n|")/);
  // "thresholds … crossed"는 기준 미달일 뿐 결과는 유효 (server_perf.sh: 종료 코드 99) — 실패로 치지 않는다
  if (err && !job.failed && !/^thresholds on metrics/.test(err[1])) job.failed = err[1].trim().slice(0, 200);
  // server_perf.sh summary 표 "| 항목 | 값 |"
  const row = s.match(/^\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|$/);
  if (row && row[1] !== '항목' && !/^-+$/.test(row[1])) job.summary.push([row[1], row[2]]);
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  else try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
}

function int(v, [min, max], name) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name}는 ${min}~${max} 사이 정수`);
  return n;
}

function start(b, baseUrl) {
  if (job?.child) throw Object.assign(new Error('이미 실행 중이에요. 끝나거나 멈춘 뒤에 다시 누르세요'), { status: 409 });
  if (!BASH) throw new Error('Git Bash를 찾지 못했어요. Git for Windows를 설치하거나 DEMO_BASH에 bash.exe 경로를 넣으세요');
  const step = b.step === 'accounts' ? 'accounts' : b.step === 'run' ? 'run' : null;
  if (!step) throw new Error('step은 accounts 또는 run');
  const users = int(b.users, LIMITS.users, '사람 수');
  const tag = String(b.tag || '');
  if (!/^[a-z0-9]{1,12}$/.test(tag)) throw new Error('실행 태그는 영문 소문자·숫자 12자 이내');
  const env = { ...process.env, BASE_URL: baseUrl, USERS: String(users), RUN_TAG: tag, MSYS_NO_PATHCONV: '1', NO_COLOR: '1' };
  const args = [SCRIPT, step];
  let desc = `계정 준비 ${users}명 (태그 ${tag})`;
  if (step === 'run') {
    const runId = String(b.runId || '');
    if (!/^\d{1,12}$/.test(runId)) throw new Error('운행 번호는 숫자');
    const spread = int(b.spread, LIMITS.spread, '도착 흩뜨림');
    const maxWait = int(b.maxWait, LIMITS.maxWait, '대기 한도');
    env.SPREAD_SEC = String(spread);
    // 구간 (기본 서울 3900023 → 부산 3900114, server_perf.sh). 역 ID는 숫자만
    for (const [k, name] of [['from', 'FROM'], ['to', 'TO']]) {
      if (b[k] == null || b[k] === '') continue;
      if (!/^\d{1,10}$/.test(String(b[k]))) throw new Error(`${k}는 역 ID 숫자`);
      env[name] = String(b[k]);
    }
    args.push(runId, '-e', `MAX_WAIT_SEC=${maxWait}`);
    desc = `몰림 시작 ${users}명 · ${spread}초 안에 도착 · 운행 ${runId}`;
  }
  const child = spawn(BASH, args, { cwd: ROOT, env, windowsHide: true, detached: process.platform !== 'win32' });
  job = { id: ++seq, step, desc, baseUrl, users, startedAt: Date.now(), endedAt: null, code: null, lines: [], progress: null, summary: [], child };
  const mine = job;
  let buf = '';
  const onData = (d) => {
    buf += d.toString('utf8');
    const parts = buf.split(/\n|\r(?!\n)/);
    buf = parts.pop();
    for (const p of parts) if (mine === job) push(p);
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('error', (e) => { if (mine === job) push(`실행 실패: ${e.message}`); });
  child.on('close', (code) => {
    if (buf && mine === job) push(buf);
    mine.code = code;
    mine.endedAt = Date.now();
    mine.child = null;
  });
  return publicJob();
}

// ------------------------------------------------------------ HTTP

function allowedOrigin(o) {
  return !!o && (ORIGINS.has(o) || DEV_ORIGIN.test(o));
}

function send(res, origin, code, obj) {
  const h = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  if (allowedOrigin(origin)) Object.assign(h, { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' });
  res.writeHead(code, h);
  res.end(JSON.stringify(obj));
}

function body(req) {
  return new Promise((resolve) => {
    let s = '';
    req.on('data', (c) => { s += c; if (s.length > 16 * 1024) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch { resolve({}); } });
  });
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin || '';
  const url = new URL(req.url, 'http://x');
  if (req.method === 'OPTIONS') {
    if (!allowedOrigin(origin)) { res.writeHead(403); res.end(); return; }
    res.writeHead(204, {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST',
      'Access-Control-Allow-Headers': 'Content-Type',
      // https 사이트 → 이 PC(127.0.0.1) 요청에 Chrome이 묻는 사설망 접근 허락 (Private Network Access)
      'Access-Control-Allow-Private-Network': 'true',
      'Access-Control-Max-Age': '600',
      Vary: 'Origin',
    });
    res.end();
    return;
  }
  // 브라우저가 아닌 요청(Origin 없음)은 상태 보기만. 바꾸는 요청은 허락한 화면에서만
  if (req.method === 'POST' && !allowedOrigin(origin)) return send(res, origin, 403, { error: '허락하지 않은 화면 주소' });
  try {
    if (req.method === 'GET' && url.pathname === '/status') {
      return send(res, origin, 200, { ok: true, version: VERSION, bash: !!BASH, limits: LIMITS, job: publicJob() });
    }
    if (req.method === 'POST' && url.pathname === '/start') {
      // k6가 쏠 서버 = 버튼을 누른 화면의 서버. 개발 화면(localhost)이면 DEMO_BASE_URL
      const baseUrl = DEV_ORIGIN.test(origin) ? DEV_BASE : origin;
      return send(res, origin, 200, { ok: true, job: start(await body(req), baseUrl) });
    }
    if (req.method === 'POST' && url.pathname === '/stop') {
      if (job?.child) { push('— 화면에서 멈춤 —'); killTree(job.child); }
      return send(res, origin, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/quit') {
      send(res, origin, 200, { ok: true });
      if (job?.child) killTree(job.child);
      setTimeout(() => process.exit(0), 300);
      return;
    }
    send(res, origin, 404, { error: '없는 주소' });
  } catch (e) {
    send(res, origin, e.status || 400, { error: e.message });
  }
});

server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `포트 ${PORT}가 이미 쓰는 중 — 실행기가 이미 켜져 있을 수 있어요` : e.message);
  process.exit(1);
});
server.listen(PORT, '127.0.0.1', () => {
  console.log(`빅데이터 시연 실행기: http://127.0.0.1:${PORT}  (bash ${BASH || '없음'}, 저장소 ${ROOT})`);
});
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { if (job?.child) killTree(job.child); process.exit(0); });
