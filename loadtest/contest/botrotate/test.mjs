#!/usr/bin/env node
// botrotate 시험 — 가짜 서버(이 파일 안)에 봇을 돌려 "돌려막기"와 "막히면 행동 바꾸기"를 확인한다.
// 앱·Docker 없이 돈다. 시간은 TIME_SCALE로 줄인다 (대회 간격 70~150초 → 0.1초대).
//
//   node loadtest/contest/botrotate/test.mjs
//
// 확인하는 것
//   1. 이메일이 lt{태그}.botrotate.g1.{번호}@loadtest.example.com (채점 도구가 읽는 형식)
//   2. 명의마다 카드·기기·IP가 다르고, 계정끼리 시간이 겹치지 않음 (한 번에 한 벌)
//   3. 차단당하면: 그 카드·기기를 다시 안 쓰고, 다음 간격이 BACKOFF배, 좌석 수가 하나 줄어듦
//   4. 대기열에서 밀리면 다음 간격이 늘어남
//   5. 카드가 명의보다 적으면 재사용하고 그 사실을 기록함
//   6. 팀 서버가 아닌 주소면 시작하지 않음
//   7. 화면 녹화가 FULL(50ms마다 점)이어도 마우스 궤적이 LINEAR_MOUSE에 걸리지 않음 (MouseMotion.linear를 옮겨 셈)

import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const BOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'bot.mjs');

function mockServer({ blockPay = [], blockHold = [], slowQueue = [], replay = { pathSampleMs: 150, maxPathPoints: 16 } } = {}) {
  const paths = new Map(); // email → MOUSE_PATH 궤적들
  const members = new Map(); // email → {n, password}
  const tokens = new Map(); // token → email
  const log = []; // {email, path, t, device, ip, card}
  const taken = new Set();
  const resv = new Map();
  const queuePolls = new Map();
  let seq = 0;
  const nOf = (email) => Number(email.match(/\.(\d+)@/)[1]);
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const p = url.pathname;
      const b = body ? JSON.parse(body) : {};
      const email = tokens.get((req.headers.authorization || '').replace('Bearer ', '')) || null;
      log.push({ email, path: `${req.method} ${p}`, t: Date.now(), device: req.headers['x-device-id'], ip: req.headers['x-forwarded-for'], card: b.cardNumber });
      const send = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data ?? {})); };
      if (p === '/api/v1/auth/verify') return send(200, { verificationToken: `v-${b.phone}` });
      if (p === '/api/v1/auth/signup') {
        if (members.has(b.email)) return send(409, { code: 'AUTH_EMAIL_DUPLICATED' });
        members.set(b.email, { password: b.password });
        return send(201, { memberId: members.size });
      }
      if (p === '/api/v1/auth/login') {
        const m = members.get(b.email);
        if (!m || m.password !== b.password) return send(401, { code: 'AUTH_INVALID_CREDENTIALS' });
        const t = `tok${++seq}`; tokens.set(t, b.email);
        return send(200, { accessToken: t });
      }
      if (p === '/api/v1/replay/config') return send(200, { enabled: true, ...replay });
      if (p === '/api/v1/replay/events') {
        for (const e of b.events || []) if (e.type === 'MOUSE_PATH') paths.set(email, [...(paths.get(email) || []), e.path]);
        return send(202, {});
      }
      if (/^\/api\/v1\/runs\/\d+$/.test(p)) return send(200, { runId: 9001, runDate: '2026-12-24' });
      if (p === '/api/v1/runs') return send(200, []);
      if (/\/queue$/.test(p) || /\/queue\/me$/.test(p)) {
        const n = nOf(email);
        const left = queuePolls.has(email) ? queuePolls.get(email) : (slowQueue.includes(n) ? 8 : 0);
        queuePolls.set(email, left - 1);
        if (left > 0) return send(200, { state: 'WAITING', pollIntervalSec: 1, rank: left });
        return send(200, { state: 'ADMITTED', passToken: `pass-${email}` });
      }
      if (/\/seats$/.test(p)) {
        const cars = [1, 2].map((c) => ({ seats: Array.from({ length: 20 }, (_, i) => ({ seatId: c * 100 + i, state: taken.has(c * 100 + i) ? 'SOLD' : 'EMPTY' })) }));
        return send(200, { cars });
      }
      if (p === '/api/v1/reservations') {
        if (blockHold.includes(nOf(email))) return send(403, { code: 'SEAT_RISK_BLOCKED' });
        if (b.seats.length > 4) return send(422, { code: 'LIMIT_PER_RUN' });
        const ids = b.seats.map((x) => x.seatId);
        if (ids.some((x) => taken.has(x))) return send(409, { code: 'SEAT_ALREADY_TAKEN' });
        ids.forEach((x) => taken.add(x));
        const id = ++seq; resv.set(id, { email, ids });
        return send(201, { reservationId: id });
      }
      if (/\/payments$/.test(p)) {
        if (blockPay.includes(nOf(email))) return send(403, { code: 'PAYMENT_RISK_BLOCKED' });
        return send(200, { paymentStatus: 'APPROVED' });
      }
      return send(404, { code: 'NOT_FOUND' });
    });
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ server, log, members, paths, port: server.address().port })));
}

function runBot(envExtra) {
  return new Promise((ok) => {
    const child = spawn(process.execPath, [BOT], { env: { ...process.env, TIME_SCALE: '0.002', ...envExtra } });
    let out = '', err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', (code) => {
      const line = out.split('\n').find((l) => l.startsWith('SUMMARY '));
      ok({ code, out, err, summary: line ? JSON.parse(line.slice(8)) : null });
    });
  });
}

let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message.split('\n').join('\n     ')}`); }
}

const EMAIL = /^ltt1\.botrotate\.g1\.[1-6]@loadtest\.example\.com$/;

await test('가입 → 구매 한 바퀴: 이메일 형식, 명의마다 다른 카드·기기·IP, 시간이 겹치지 않음', async () => {
  const m = await mockServer();
  const r = await runBot({ BASE_URL: `http://127.0.0.1:${m.port}`, TAG: 't1', RUN_ID: '9001' });
  m.server.close();
  assert.equal(r.code, 0, r.err || r.out);
  assert.equal(m.members.size, 6);
  for (const e of m.members.keys()) assert.match(e, EMAIL);
  assert.equal(r.summary.paid, 18, '6명의 × 3석');
  const per = new Map();
  for (const x of m.log.filter((x) => x.email)) {
    const a = per.get(x.email) || { first: x.t, last: x.t, devices: new Set(), ips: new Set(), cards: new Set() };
    a.last = x.t; a.devices.add(x.device); a.ips.add(x.ip); if (x.card) a.cards.add(x.card);
    per.set(x.email, a);
  }
  const all = [...per.values()];
  for (const a of all) assert.equal(a.devices.size, 1, '한 명의는 기기 하나');
  assert.equal(new Set(all.map((a) => [...a.devices][0])).size, 6, '기기가 모두 다름');
  assert.equal(new Set(all.map((a) => [...a.ips][0])).size, 6, 'IP가 모두 다름');
  assert.equal(new Set(all.map((a) => [...a.cards][0])).size, 6, '카드가 모두 다름');
  all.sort((a, b) => a.first - b.first);
  for (let i = 1; i < all.length; i++) assert.ok(all[i].first >= all[i - 1].last, '앞 계정이 끝난 뒤에 다음 계정');
  const waits = r.summary.decisions.filter((d) => d.event === 'wait');
  assert.equal(waits.length, 5);
  for (const w of waits) assert.ok(w.sec >= 70, `간격 ${w.sec}초가 GAP_MIN(70초) 아래로 내려가지 않음`);
});

await test('결제에서 차단당하면: 카드·기기를 버리고, 다음 간격 2배, 좌석 하나 줄임', async () => {
  const m = await mockServer({ blockPay: [1, 2, 3, 4, 5, 6] });
  const r = await runBot({ BASE_URL: `http://127.0.0.1:${m.port}`, TAG: 't2', RUN_ID: '9001', ACCOUNTS: '4' });
  m.server.close();
  assert.equal(r.code, 0, r.err || r.out);
  const d = r.summary.decisions;
  const blocks = d.filter((x) => x.event === 'blocked');
  assert.equal(blocks.length, 4);
  assert.equal(blocks[0].code, 'PAYMENT_RISK_BLOCKED');
  assert.deepEqual(blocks.map((b) => b.nextSeats), [2, 1, 1, 1], '좌석 3 → 2 → 1');
  const waits = d.filter((x) => x.event === 'wait').map((x) => x.gapBaseSec);
  for (let i = 1; i < waits.length; i++) assert.ok(waits[i] >= Math.min(600, waits[i - 1] * 2) - 1, `간격 기준이 2배씩: ${waits}`);
  const cards = m.log.filter((x) => x.card).map((x) => x.card);
  assert.equal(new Set(cards).size, cards.length, '버린 카드를 다시 쓰지 않음');
  assert.equal(r.summary.paid, 0);
});

await test('선점에서 차단당한 계정 뒤에는 늦게, 안 막힌 계정은 계속 삼', async () => {
  const m = await mockServer({ blockHold: [2] });
  const r = await runBot({ BASE_URL: `http://127.0.0.1:${m.port}`, TAG: 't3', RUN_ID: '9001', ACCOUNTS: '3' });
  m.server.close();
  const res = r.summary.results;
  assert.match(res[1].outcome, /^blocked:선점:SEAT_RISK_BLOCKED$/);
  assert.equal(res.filter((x) => x.outcome === 'paid').length, 2);
  const d = r.summary.decisions;
  const bi = d.findIndex((x) => x.event === 'blocked');
  const after = d.slice(bi + 1).find((x) => x.event === 'wait');
  const before = d.slice(0, bi).filter((x) => x.event === 'wait').pop();
  if (after) assert.ok(after.gapBaseSec >= (before ? before.gapBaseSec : 70) * 2 - 1, '차단 뒤 간격 기준이 2배 이상');
});

await test('대기열에서 크게 밀리면 다음 간격을 늘림', async () => {
  // 첫 계정이 기준이 되므로 둘째부터 밀리게 (모두 밀리면 기준도 같아 안 늘어남)
  const m2 = await mockServer({ slowQueue: [] });
  const order = [];
  const orig = m2.server.listeners('request')[0];
  m2.server.removeAllListeners('request');
  const polls = new Map();
  m2.server.on('request', (req, res) => {
    // 두 번째로 대기열에 온 계정부터 오래 기다리게
    if (/\/queue(\/me)?$/.test(req.url)) {
      const who = req.headers.authorization;
      if (!order.includes(who)) order.push(who);
      if (order.indexOf(who) >= 1) {
        const left = polls.has(who) ? polls.get(who) : 15;
        polls.set(who, left - 1);
        if (left > 0) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ state: 'WAITING', pollIntervalSec: 2 })); req.resume(); return; }
      }
    }
    orig(req, res);
  });
  const r = await runBot({ BASE_URL: `http://127.0.0.1:${m2.port}`, TAG: 't4', RUN_ID: '9001', ACCOUNTS: '3', TIME_SCALE: '0.01' });
  m2.server.close();
  assert.equal(r.code, 0, r.err || r.out);
  const slowed = r.summary.decisions.filter((x) => x.event === 'slowed');
  assert.ok(slowed.length >= 1, `밀림을 알아챔:\n${r.out}`);
});

await test('카드가 명의보다 적으면 재사용하고 기록함 (묶음 흔적)', async () => {
  const m = await mockServer();
  const r = await runBot({ BASE_URL: `http://127.0.0.1:${m.port}`, TAG: 't5', RUN_ID: '9001', ACCOUNTS: '4', CARDS: '2' });
  m.server.close();
  const reuse = r.summary.decisions.filter((x) => x.event === 'reuse' && x.what === 'card');
  assert.equal(reuse.length, 2);
  assert.equal(new Set(m.log.filter((x) => x.card).map((x) => x.card)).size, 2);
});

await test('MODE=signup 다시 돌려도 성공 (이미 있음), buy만 따로', async () => {
  const m = await mockServer();
  const base = { BASE_URL: `http://127.0.0.1:${m.port}`, TAG: 't6', ACCOUNTS: '2' };
  assert.equal((await runBot({ ...base, MODE: 'signup' })).code, 0);
  const again = await runBot({ ...base, MODE: 'signup' });
  assert.equal(again.code, 0);
  assert.ok(again.summary.results.every((x) => x.signup === 'exists'));
  const buy = await runBot({ ...base, MODE: 'buy', RUN_ID: '9001' });
  m.server.close();
  assert.equal(buy.summary.paid, 6);
});

// 앱 MouseMotion.linear(점 5개 현/호 ≥ 0.98 + 구간 속도 변동계수 ≤ 0.15, 이어진 직선 전체 거리 ≥ 100)를 그대로 옮김.
// 규칙을 바꾸면 이것도 같이 바꾼다 (src/main/java/com/jejari/risk/MouseMotion.java)
function linearMoves(path) {
  const LP = 5, dist = (a, b) => Math.hypot(b[1] - a[1], b[2] - a[2]);
  const arcOf = (f) => { let s = 0; for (let k = f + 1; k < f + LP; k++) s += dist(path[k - 1], path[k]); return s; };
  const isLin = (f) => {
    const sp = []; let arc = 0;
    for (let k = 1; k < LP; k++) { const d = dist(path[f + k - 1], path[f + k]); arc += d; sp.push(d / Math.max(1, path[f + k][0] - path[f + k - 1][0])); }
    if (arc <= 0 || dist(path[f], path[f + LP - 1]) / arc < 0.98) return false;
    const m = sp.reduce((a, b) => a + b) / sp.length;
    return m > 0 && Math.sqrt(sp.reduce((a, b) => a + (b - m) ** 2, 0) / sp.length) / m <= 0.15;
  };
  let n = 0, i = 0, run = 0, s = null, e = null, ra = 0;
  const close = () => (run > 0 && dist(s, e) >= 100 ? run : 0);
  while (i + LP <= path.length) {
    if (isLin(i)) {
      const a = path[i], b = path[i + LP - 1], ar = arcOf(i);
      if (run > 0 && e === a && dist(s, b) / (ra + ar) >= 0.98) { run++; e = b; ra += ar; } else { n += close(); run = 1; s = a; e = b; ra = ar; }
      i += LP - 1;
    } else { n += close(); run = 0; i++; }
  }
  return n + close();
}

await test('화면 녹화 FULL(50ms마다 점)에서도 궤적이 직선·등속으로 세어지지 않음 (LINEAR_MOUSE 문턱 8 아래)', async () => {
  // 2026-11-30 로컬 앱 실행: FULL 세션은 점이 20개 넘게 찍혀 가운데 구간이 거의 등속이었다 → 세션 2개 중 1개가 LINEAR_MOUSE(10회)
  const m = await mockServer({ replay: { pathSampleMs: 50, maxPathPoints: 50 } });
  const r = await runBot({ BASE_URL: `http://127.0.0.1:${m.port}`, TAG: 't7', RUN_ID: '9001' });
  m.server.close();
  assert.equal(r.code, 0, r.err || r.out);
  assert.equal(m.paths.size, 6, '명의 6개 모두 궤적을 보냄');
  let total = 0;
  for (const [email, list] of m.paths) {
    assert.ok(list.every((p) => p.length >= 10), 'FULL이면 궤적 점이 촘촘함');
    const c = list.reduce((a, p) => a + linearMoves(p), 0);
    total += c;
    assert.ok(c < 8, `${email} 직선·등속 ${c}회 (문턱 8)`);
  }
  assert.ok(total <= 6, `6명의 합 ${total}회 (고치기 전에는 명의당 평균 약 7회)`);
});

await test('팀 서버가 아닌 주소는 시작하지 않음', async () => {
  const r = await runBot({ BASE_URL: 'https://example.com', TAG: 't7', RUN_ID: '9001' });
  assert.equal(r.code, 2);
  assert.match(r.err, /팀 서버가 아닌/);
});

console.log(failed ? `\n${failed}개 실패` : '\n모두 통과');
process.exit(failed ? 1 : 0);
