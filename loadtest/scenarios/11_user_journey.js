// 시나리오 11: 정상 사용자 전체 흐름 — 실제 앱 (DATA-03의 "정상 사용자" 쪽, PERF-01 기준 수치)
//
// 한 VU = 실제 회원 한 명. 가입된 계정으로 아래 흐름을 한 번 끝까지 간다.
//   로그인(JWT) → 열차 조회(역 목록·운행 상세) → 대기열 진입·입장 대기 → 좌석 배치도(입장 토큰)
//   → 좌석 선점(빈 좌석 중 무작위, 이미 잡혔으면 다른 좌석으로 최대 HOLD_RETRY번) → 결제(모의 PG 승인) → 대기열 나가기
//
// 무엇을 보나
//   - 사람 한 명이 예매를 끝내는 비율(journey_success)과 걸린 시간(journey_ms), 단계별 응답 시간(http_req_duration{name:…})
//   - 정상 사용자끼리 같은 좌석을 고른 횟수(seat_conflict): 좌석을 무작위로 골라도 생긴다. 오류가 아니라 경합 지표
//   - 같은 수치를 Grafana "제자리 · 앱 개요"와 함께 보면 어느 단계가 병목인지 찾을 수 있다 (개선 전후 비교의 기준)
//
// 준비 (실제 앱만, Mock 서버는 이 흐름을 흉내 내지 않음)
//   1) docker compose up -d (oracle healthy, 시드의 판매 중 운행 9001)
//   2) .env에 비밀값 3종 (JEJARI_HMAC_KEY·JEJARI_ENC_KEYS·JEJARI_PEPPER_KEYS)
//   3) 앱을 신뢰 프록시 옵션으로 실행 (계정을 만들 때 IP당 가입 제한을 피하려고 요청마다 다른 IP를 X-Forwarded-For로 보냄)
//        ./gradlew bootRun --args="--jejari.auth.trusted-proxies=127.0.0.1,0:0:0:0:0:0:0:1"
//   4) ./run.sh 11   (또는 ./run.sh journey -e USERS=100 -e SPREAD_SEC=30)
//
// 계정 (ACCOUNTS)
//   create   (기본) 실행마다 USERS명을 새로 가입시킨다. 로컬처럼 X-Forwarded-For를 믿는 앱에서
//   prepare  RUN_TAG를 고정해 계정만 만들고 끝낸다. 이미 로그인되는 계정은 건너뛰어 여러 번 나눠 돌려도 된다.
//            공용 서버는 모든 요청이 내 IP 하나라 가입 제한(시간당 최대 100회, 본인인증·가입 각 1회 = 계정 50개)에 걸린다
//            → 걸리면 몇 명까지 만들었는지와 할 일을 알려 주고 멈춘다 (loadtest/tools/server_perf.sh accounts)
//   existing 같은 RUN_TAG로 prepare해 둔 계정을 쓴다. 가입을 하지 않아 측정 직전에 서버 CPU를 쓰지 않는다
//
// 사람 역할 (HUMAN_PCT, 기본 0 = 모두 예전처럼 API만 빠르게 = 봇처럼 보임) — 빅데이터 시연 (12-02)
//   HUMAN_PCT=70이면 70%는 "사람 역할": 열차 검색 → 실제 사람 녹화의 단계별 시간만큼 머뭇거림 → 그 녹화(마우스 궤적·클릭)를
//   자기 로그인 세션의 화면 녹화로 올림 → 선점·결제. 녹화는 대회(11-24) 사람 참가자 녹화를 서버에서 읽기 전용으로 내보낸 것
//   (loadtest/tools/export-human-replays.sh → loadtest/results/human-replays.jsonl, 깃에 안 올라감). 나머지는 봇처럼 바로바로.
//   사람 역할도 k6다 — 영상·발표에서는 "실제 사람 녹화를 재생한 시험 계정"이라고 밝힌다.
//
// 끝나면: Oracle에 @loadtest.example.com 회원과 결제된 예약(좌석 SOLD)이 남는다. 반복해서 돌리면 빈 좌석이 줄어든다.
// 깨끗이 다시 하려면 Oracle 볼륨을 초기화한다 (loadtest/README.md 시나리오 10의 "끝난 뒤").
import { check, sleep } from 'k6';
import exec from 'k6/execution';
import http from 'k6/http';
import { SharedArray } from 'k6/data';
import { Counter, Rate, Trend } from 'k6/metrics';
import { RUN_ID } from '../config.js';
import { identity, fakeIp, verify, signup, login, authSmokeTest, fail } from '../lib/auth.js';
import { browse, queueUntilAdmitted, queueLeave, emptySeats, hold, pay, pick, codeOf, uuid, loadCard, setDevice, bearer, runDate, search } from '../lib/journey.js';
import { safeJson, url } from '../lib/helpers.js';

// ── 사람 역할 ─────────────────────────────────────────────
const HUMAN_PCT = Math.min(100, Math.max(0, Number(__ENV.HUMAN_PCT || 0)));
const REPLAYS = new SharedArray('human-replays', () => {
  if (!HUMAN_PCT) return [];
  let raw = '';
  try { raw = open(__ENV.REPLAYS || '../results/human-replays.jsonl'); } catch (e) { /* 없으면 아래에서 멈춤 */ }
  return raw.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)).filter((r) => r.events && r.events.length);
});
if (HUMAN_PCT && !REPLAYS.length) throw new Error('HUMAN_PCT를 쓰려면 사람 녹화 파일이 필요합니다: loadtest/results/human-replays.jsonl (tools/export-human-replays.sh)');
// 사람 역할인가: 번호를 고르게 섞어 (앞쪽만 사람이 되지 않게)
const isHuman = (i) => HUMAN_PCT > 0 && ((i * 37) % 100) < HUMAN_PCT;
const humanOk = new Rate('human_success');
const botOk = new Rate('bot_success');

/** 녹화를 화면 단위로 나눔: search · seats · pay. 각 단계의 사람 시간(초)과 그 이벤트 */
function phasesOf(rec) {
  const by = {};
  for (const e of rec.events) {
    const k = /seats/.test(e.screen || '') ? 'seats' : /pay/.test(e.screen || '') ? 'pay' : 'search';
    (by[k] = by[k] || []).push(e);
  }
  const out = {};
  for (const k of Object.keys(by)) {
    const ev = by[k];
    const t0 = ev[0].t_offset_ms || 0;
    const last = ev.reduce((m, e) => Math.max(m, (e.t_offset_ms || 0) + (e.path ? (e.path[e.path.length - 1] || [0])[0] : 0)), t0);
    out[k] = { ev, t0, sec: Math.max(1.2, (last - t0) / 1000) };
  }
  return out;
}

let replaySeq = 0;
/** 한 단계의 사람 녹화를 "방금 그 시간 동안 이 세션에서 일어난 일"로 올린다 (화면 녹화기와 같은 모양) */
function uploadPhase(token, ph, startedAt, runId) {
  if (!ph) return;
  replaySeq = Math.max(replaySeq + 1, startedAt * 1000);
  const events = ph.ev.map((e) => {
    const ev = { seq: replaySeq++, ts: startedAt + Math.max(0, (e.t_offset_ms || 0) - ph.t0), type: e.type, screen: e.screen };
    for (const f of ['target', 'x', 'y', 'path', 'pointer', 'label']) if (e[f] !== undefined && e[f] !== null) ev[f] = e[f];
    if (ev.screen !== 'search') ev.runId = Number(runId);
    return ev;
  });
  http.post(url('/api/v1/replay/events'), JSON.stringify({ events }), { headers: bearer(token), tags: { name: 'replay' } });
}

const USERS = Math.min(2000, Math.max(1, Number(__ENV.USERS || 30)));
const SPREAD_SEC = Math.max(0, Number(__ENV.SPREAD_SEC || 20));     // 사용자가 이 시간 안에 흩어져 도착
const FROM = __ENV.FROM || '3900023';                                // 서울 (시드)
const TO = __ENV.TO || '3900114';                                    // 부산 (시드)
const PAY = (__ENV.PAY || 'yes') !== 'no';
const CARD = __ENV.CARD || '';                                       // 주면 모든 사람이 이 카드 하나 (끝자리 1 = 모의 PG 승인)
// 기본은 사람마다 다른 테스트 카드 (끝자리 1 = 승인). 같은 카드 하나를 수백 명이 쓰면 그 카드가 위험 점수의 "결제 수단" 신호가 되고,
// "카드 한 장에 붙는 명의 수 상한"(payment.max_ci_per_card, ERD v37)을 켠 서버에서는 결제가 거절돼 성능이 아니라 그 규칙을 재게 된다
const cardOf = (tag, i) => CARD || loadCard(tag, i); // 49…: 시연·결제 화면 카드와 겹치지 않고 RUN_TAG마다 새 카드 (lib/journey.js)
const HOLD_RETRY = Math.max(1, Number(__ENV.HOLD_RETRY || 3));
const MAX_WAIT_SEC = Number(__ENV.MAX_WAIT_SEC || 120);
const P95_MS = Number(__ENV.P95_MS || 1000);                         // 로그인 외 단계의 p95 기준
const LOGIN_P95_MS = Number(__ENV.LOGIN_P95_MS || 2000);              // Argon2id는 일부러 느림
const SUCCESS_RATE = Number(__ENV.SUCCESS_RATE || 0.95);
const ACCOUNTS = (__ENV.ACCOUNTS || 'create').toLowerCase();
if (!['create', 'prepare', 'existing'].includes(ACCOUNTS)) throw new Error(`ACCOUNTS는 create · prepare · existing 중 하나: ${ACCOUNTS}`);
if (ACCOUNTS !== 'create' && !__ENV.RUN_TAG) throw new Error(`ACCOUNTS=${ACCOUNTS}에는 RUN_TAG를 고정해야 합니다 (같은 태그 = 같은 계정)`);

// identity의 seq 영역 (0~9999). 시나리오 10과 같은 함수를 쓰지만 실행 태그가 달라 겹치지 않는다
const SEQ_SMOKE = 999;   // authSmokeTest가 쓰는 번호. 사용자 번호는 0부터, 999를 건너뜀
const seqOf = (i) => (i >= SEQ_SMOKE ? i + 1 : i);

const journeyOk = new Rate('journey_success');            // 예매를 끝까지 마친 비율
const journeyMs = new Trend('journey_ms', true);           // 로그인부터 결제까지 (도착 대기 제외)
const queueWait = new Trend('queue_wait_sec');             // 진입 → 입장까지
const seatConflict = new Counter('seat_conflict');         // 고른 좌석이 그 사이 잡힘 (정상 경합)
const failedAt = new Counter('journey_failed');            // 단계 태그(stage)로 어디서 멈췄는지
const soldOut = new Counter('journey_sold_out');           // 빈 좌석이 없음 (반복 실행으로 좌석이 다 팔린 경우)

export const options = {
  setupTimeout: '15m', // 계정 만들기 (Argon2id라 한 명에 수백 ms)
  scenarios: {
    journey: {
      executor: 'per-vu-iterations',
      vus: ACCOUNTS === 'prepare' ? 1 : USERS, // prepare는 setup에서 계정만 만들고 본 흐름은 돌지 않음
      iterations: 1,
      maxDuration: `${SPREAD_SEC + MAX_WAIT_SEC + 120}s`,
    },
  },
  thresholds: ACCOUNTS === 'prepare' ? {} : {
    journey_success: [`rate>=${SUCCESS_RATE}`],
    'http_req_duration{name:login}': [`p(95)<${LOGIN_P95_MS}`],
    'http_req_duration{name:queue_enter}': [`p(95)<${P95_MS}`],
    'http_req_duration{name:seat_map}': [`p(95)<${P95_MS}`],
    'http_req_duration{name:hold}': [`p(95)<${P95_MS}`],
    'http_req_duration{name:pay}': [`p(95)<${P95_MS * 2}`],   // 모의 PG 호출 포함
  },
};

export function setup() {
  const tag = (__ENV.RUN_TAG || Math.random().toString(36).slice(2, 6)).toLowerCase();
  // 가입 → 로그인 한 번 (비밀값·Oracle·IP 제한 문제를 한 줄 원인으로).
  // prepare·existing은 태그가 고정이라 같은 점검 계정이 이미 있어(409) 건너뛴다. 그 대신 계정 로그인을 먼저 해 본다
  if (ACCOUNTS === 'create') {
    authSmokeTest(tag);
    // 사용자 계정 만들기 (본인인증 + 가입). 실패하면 이유와 함께 중단
    for (let i = 0; i < USERS; i++) {
      const id = identity(tag, seqOf(i));
      const ip = fakeIp(100 + i);
      const v = verify(id, { ip, tag: 'setup_verify' });
      if (!v.token) fail(`계정 ${i + 1}/${USERS} 본인인증`, v.res);
      const s = signup(v.token, id, { ip, tag: 'setup_signup' });
      if (s.status !== 201) fail(`계정 ${i + 1}/${USERS} 가입`, s);
    }
  } else if (ACCOUNTS === 'prepare') {
    prepareAccounts(tag);
    return { tag, prepareOnly: true };
  } else {
    // existing: 처음·마지막 계정이 로그인되면 그 사이도 만들어져 있다고 본다 (prepare는 앞에서부터 차례로 만듦)
    for (const i of [0, USERS - 1]) {
      const id = identity(tag, seqOf(i));
      const l = login(id.email, id.password, { ip: fakeIp(50001 + i), tag: 'setup_login' });
      if (l.status !== 200) {
        throw new Error(`계정 ${i + 1}/${USERS}(${id.email})로 로그인하지 못했습니다(${l.status}). `
          + `먼저 같은 RUN_TAG=${tag}, USERS=${USERS}로 ACCOUNTS=prepare를 돌리세요.`);
      }
    }
  }

  // 대기열이 이 운행을 받는지 한 번 확인 (판매 중이 아니면 모든 VU가 같은 이유로 실패하므로 미리 알려 줌)
  const first = identity(tag, seqOf(0));
  const l = login(first.email, first.password, { ip: fakeIp(50000), tag: 'preflight' });
  if (l.status !== 200) fail('로그인', l);
  const token = (safeJson(l) || {}).accessToken;
  const q = queueUntilAdmitted(token, { maxWaitSec: 30 });
  if (!q.ok) {
    const why = {
      RUN_NOT_ON_SALE: `운행 ${RUN_ID}이 판매 중이 아닙니다. 시드(db/seed)의 ON_SALE 운행(9001·9002)인지, 판매 기간이 지나지 않았는지 확인하세요 (-e RUN_ID=...).`,
      QUEUE_WAIT_TIMEOUT: '30초 안에 입장하지 못했습니다. 다른 부하가 돌고 있지 않은지, 입장 스케줄러(jejari.queue.scheduler-enabled)가 켜져 있는지 확인하세요.',
    };
    throw new Error(`사전 점검 실패(대기열): ${q.status} ${q.code}. ${why[q.code] || ''}`);
  }
  const map = emptySeats(token, q.passToken, { from: FROM, to: TO });
  queueLeave(token);
  if (!map.seats) throw new Error(`사전 점검 실패(좌석 배치도): ${map.res.status} ${codeOf(map.res)}. FROM=${FROM}, TO=${TO}가 운행 ${RUN_ID}의 정차역인지 확인하세요.`);
  if (map.seats.length < USERS) {
    console.warn(`빈 좌석 ${map.seats.length}석 < 사용자 ${USERS}명: 일부는 매진(journey_sold_out)으로 끝납니다.`);
  }
  return { tag };
}

// 앞에서부터 차례로: 이미 로그인되면 건너뛰고, 아니면 본인인증 + 가입. 가입 제한(429)에 걸리면 진행 상황과 할 일을 알리고 멈춘다
function prepareAccounts(tag) {
  let made = 0;
  let had = 0;
  for (let i = 0; i < USERS; i++) {
    const id = identity(tag, seqOf(i));
    const ip = fakeIp(100 + i);
    const l = loginPatiently(id, ip);
    if (l.status === 200) {
      had++;
      continue;
    }
    if (l.status === 429) {
      throw new Error(`로그인 제한(429)이 풀리지 않음: 계정 ${i}/${USERS}개까지 확인. 서버의 auth.login_rate_per_min을 600으로 올렸는지 확인하세요.`);
    }
    const v = verify(id, { ip, tag: 'setup_verify' });
    const s = v.token ? signup(v.token, id, { ip, tag: 'setup_signup' }) : v.res;
    if (s.status === 201 || s.status === 409) { // 409 = 이미 있음 (로그인이 다른 이유로 실패한 경우)
      if (s.status === 201) made++;
      else had++;
      continue;
    }
    if (s.status === 429) {
      throw new Error(`가입 제한(429)에 걸림: 계정 ${i}/${USERS}개까지 준비됨 (이번에 ${made}개 새로, ${had}개는 이미 있음). `
        + '공용 서버는 모든 요청이 내 IP 하나라 시간당 계정 50개가 한도입니다. 서버에서 가입 제한 키를 지운 뒤(체크리스트 "계정 준비") '
        + '같은 명령을 다시 돌리면 이어서 만듭니다.');
    }
    fail(`계정 ${i + 1}/${USERS} ${v.token ? '가입' : '본인인증'}`, s);
  }
  console.log(`계정 준비 끝: ${USERS}개 (새로 ${made}개, 이미 있던 것 ${had}개). RUN_TAG=${tag}`);
}

// 로그인 제한·로그인 대기실(429)이면 Retry-After만큼(없으면 5초) 기다렸다 다시. 계정 준비는 서두를 일이 없다
function loginPatiently(id, ip) {
  let l = login(id.email, id.password, { ip, tag: 'setup_login' });
  for (let k = 0; k < 12 && l.status === 429; k++) {
    sleep(Number(l.headers['Retry-After']) > 0 ? Number(l.headers['Retry-After']) : 5);
    l = login(id.email, id.password, { ip, tag: 'setup_login' });
  }
  return l;
}

export default function (data) {
  if (data.prepareOnly) return;
  const i = exec.vu.idInTest - 1;
  const id = identity(data.tag, seqOf(i));
  const ip = fakeIp(60000 + i);
  sleep(Math.random() * SPREAD_SEC); // 도착 시각을 흩뜨림

  let human = false; // 사람 역할인가 (로그인 뒤 정함)
  const started = Date.now();
  const stop = (stage) => {
    (human ? humanOk : botOk).add(false);
    // 요약 json에는 태그별 수가 안 남아서, 어디서 왜 멈췄는지(예: pay_PAYMENT_CARD_LINK_LIMIT)를 로그로도 남긴다 (11-26 공용 서버 연습)
    console.warn(`멈춤: ${stage}`);
    failedAt.add(1, { stage });
    journeyOk.add(false);
  };

  // 1) 로그인. 실제 로그인 화면처럼 429 + Retry-After(로그인 대기실이 가득 참)면 그 초만큼 기다렸다 다시 (최대 10번)
  let l = login(id.email, id.password, { ip, tag: 'login' });
  for (let k = 0; k < 10 && l.status === 429 && Number(l.headers['Retry-After']) > 0; k++) {
    sleep(Number(l.headers['Retry-After']) * (0.8 + Math.random() * 0.4));
    l = login(id.email, id.password, { ip, tag: 'login' });
  }
  if (!check(l, { '로그인 200': (r) => r.status === 200 })) return stop('login');
  const token = (safeJson(l) || {}).accessToken;

  // 사람 역할: 이 사람 몫의 실제 사람 녹화 하나 + 자기 기기 ID
  human = isHuman(i);
  const ph = human ? phasesOf(REPLAYS[i % REPLAYS.length]) : null;
  if (human) setDevice(`k6h${data.tag}x${i}dev`);

  // 2) 열차 조회 (비회원 API). 사람 역할은 로그인한 채로 날짜 검색까지 하고, 그 화면에서 머뭇거린 시간만큼 기다림
  if (!browse(RUN_ID, FROM, TO)) return stop('browse');
  if (human) {
    const t = Date.now();
    const date = runDate(RUN_ID, FROM, TO);
    if (date) search(token, FROM, TO, date);
    sleep(ph.search ? ph.search.sec : 3);
    uploadPhase(token, ph.search, t, RUN_ID);
  }

  // 3) 대기열
  const q = queueUntilAdmitted(token, { maxWaitSec: MAX_WAIT_SEC });
  queueWait.add(q.waitedSec);
  if (!check(q, { '대기열 입장': (r) => r.ok })) return stop(`queue_${q.code || q.status}`);

  try {
    // 4) 좌석 배치도 → 5) 빈 좌석 중 무작위 선점 (잡혔으면 배치도를 다시 받아 다른 좌석)
    let reservationId = null;
    for (let attempt = 0; attempt < HOLD_RETRY && reservationId == null; attempt++) {
      const map = emptySeats(token, q.passToken, { from: FROM, to: TO });
      if (!map.seats) return stop(`seat_map_${map.res.status}`);
      if (map.seats.length === 0) {
        soldOut.add(1);
        return stop('sold_out');
      }
      if (human && attempt === 0) {
        const t = Date.now();
        sleep(ph.seats ? ph.seats.sec : 4);
        uploadPhase(token, ph.seats, t, RUN_ID);
      } else if (human) {
        sleep(1.5 + Math.random() * 2); // 뺏겼다는 안내를 보고 다시 고르는 시간
      }
      const h = hold(token, q.passToken, { from: FROM, to: TO, seatIds: [pick(map.seats)] });
      if (h.status === 200 || h.status === 201) {
        reservationId = (safeJson(h) || {}).reservationId;
      } else if (codeOf(h) === 'SEAT_ALREADY_TAKEN') {
        seatConflict.add(1);
      } else {
        return stop(`hold_${codeOf(h) || h.status}`);
      }
    }
    if (reservationId == null) return stop('hold_retry_exhausted');

    // 6) 결제 (모의 PG). 새로 처리하면 201, 같은 멱등 키로 다시 보내면 200
    if (PAY && human) {
      const t = Date.now();
      sleep(ph.pay ? ph.pay.sec : 3);
      uploadPhase(token, ph.pay, t, RUN_ID);
    }
    if (PAY) {
      const p = pay(token, reservationId, { cardNumber: cardOf(data.tag, i), idempotencyKey: uuid() });
      const body = safeJson(p) || {};
      if (!check(p, { '결제 승인': (r) => (r.status === 201 || r.status === 200) && body.paymentStatus === 'APPROVED' })) {
        return stop(`pay_${codeOf(p) || body.paymentStatus || p.status}`);
      }
    }

    journeyOk.add(true);
    (human ? humanOk : botOk).add(true);
    journeyMs.add(Date.now() - started);
  } finally {
    queueLeave(token); // 입장 자리를 비워 다음 사람이 들어오게
  }
}
