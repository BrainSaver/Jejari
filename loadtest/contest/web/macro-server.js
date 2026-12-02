// 공용 서버용 시연 매크로 실행기 — 봇 대회 진행 화면 없이 /api/macro만 (macro.js).
//
// 발표 때만 켜고 끝나면 끈다 (compose.server.yaml 프로필 demo):
//   켜기  docker compose -f compose.yaml -f deploy/compose.server.yaml --profile demo up -d macro
//   끄기  docker compose -f compose.yaml -f deploy/compose.server.yaml stop macro
// 꺼져 있으면 Caddy의 /api/macro가 502 → 화면 버튼이 저절로 사라진다.
//
// 지키는 것
// - 127.0.0.1에서만 연다. 밖에서는 Caddy가 넘기는 /api/macro만 닿는다
// - 무언가를 바꾸는 요청(시작·중지·명절 운행·로그 표)은 관리자 SUPERVISOR 토큰이 있어야 한다 (앱에 물어 확인).
//   공용 서버 compose는 시연 편의로 MACRO_REQUIRE_ADMIN=no (12-01) — 그때 관리자 API는 .env의 처음 관리자 계정으로 부르고,
//   그래도 누구나 시작할 수 있는 건 운영 설정 demo.macro_button = Y인 동안뿐 (demoGate, 12-02). N이면 관리자 토큰이 있어야 한다.
//   발표가 끝나면 스위치를 N으로 돌리고 실행기도 끈다
// - 봇은 가벼운 것만: 사재기·botrotate (브라우저를 띄우는 botb·botc는 서버 메모리를 많이 써서 뺌). MACRO_BOTS로 바꿈
//
// 환경 변수: BASE_URL(기본 http://127.0.0.1:8080) · PORT(8098) · MACRO_BOTS(hoard,botrotate) · MACRO_REQUIRE_ADMIN(no면 끔, 시험용)
// 의존성 없음 (Node 기본 모듈만)
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const macros = require('./macro.js');

const CONTEST = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 8098);
const HOST = process.env.HOST || '127.0.0.1';
const BASE_URL = (process.env.BASE_URL || 'http://127.0.0.1:8080').replace(/\/+$/, '');
const BOTS = (process.env.MACRO_BOTS || 'hoard,botrotate').split(',').map((s) => s.trim()).filter(Boolean);
const REQUIRE_ADMIN = process.env.MACRO_REQUIRE_ADMIN !== 'no';

function discoverBots() {
  const out = [];
  for (const d of fs.readdirSync(CONTEST, { withFileTypes: true })) {
    if (!d.isDirectory() || !d.name.startsWith('bot')) continue;
    const dir = path.join(CONTEST, d.name);
    const bot = { name: d.name, dir, ok: false, problem: '', needs: [], env: {}, owner: '' };
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir, 'bot.json'), 'utf8'));
      Object.assign(bot, { owner: m.owner || '', cmd: m.run, needs: m.needs || [], env: m.env || {} });
      bot.ok = Array.isArray(m.run) && m.run.length > 0;
      if (!bot.ok) bot.problem = 'bot.json의 run이 비었음';
    } catch (e) {
      bot.problem = `bot.json을 읽지 못함: ${e.message}`;
    }
    out.push(bot);
  }
  return out;
}

function killTree(p) {
  if (!p || p.exitCode !== null) return;
  try { process.kill(-p.pid, 'SIGTERM'); } catch { try { p.kill('SIGTERM'); } catch { /* 이미 끝남 */ } }
}

function body(req) {
  return new Promise((resolve) => {
    let s = '';
    req.on('data', (c) => { s += c; if (s.length > 64 * 1024) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch { resolve({}); } });
  });
}
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

const macro = macros.create({
  discoverBots, nodePath: () => process.env.NODE_PATH || '', killTree, readEnv: () => ({}), contestRunning: () => false,
  BASE_URL, WIN: false, requireAdmin: REQUIRE_ADMIN, allowedBots: BOTS, demoGate: !REQUIRE_ADMIN,
});

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (await macro.handle(req, res, url, body, json)) return;
  json(res, 404, { error: '없는 주소' });
}).listen(PORT, HOST, () => {
  console.log(`시연 매크로 실행기: http://${HOST}:${PORT}/api/macro  (앱 ${BASE_URL}, 봇 ${BOTS.join(',')}, 관리자만 ${REQUIRE_ADMIN ? '예' : '아니오'})`);
});

for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { macro.stop(); process.exit(0); });
