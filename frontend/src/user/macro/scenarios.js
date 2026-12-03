import { ApiError } from '../../api/client.js';
import { MACRO_PASSWORD, sleep, Stopped } from './kit.js';

/**
 * 화면 매크로 시나리오 (12-02 팀 확정: "매크로의 목적 = 우리가 막는 모든 방식을 하나씩 보여 주기").
 *
 * 점수 규칙 8개 (하나만 걸려도 케이스 → 결제 자동 멈춤 "이용 확인이 필요해요"): 그 규칙에 걸리는 행동을 한 뒤, 사람 속도로
 *   예매해 결제 직전 점수 계산(RiskScoreNow)에 막히는 데까지. 오른쪽 세로 패널(RiskLive)에 그 규칙 점수가 오르는 게 보인다.
 *   그 규칙만 걸리게 나머지(마우스·단계 속도)는 사람처럼 한다.
 * 즉시 막힘 5개: 매수 한도 · 결제 전 캡챠 · 카드 명의 한도 · 대기열 건너뛰기 · IP 가입 한도. 점수를 기다리지 않고 그 요청에서 거절.
 *
 * 시나리오 하나 = 새 시험 계정(보통 새 기기)이라 점수가 시나리오끼리 섞이지 않는다.
 * run(k, ui) → { blocked: 막혔나, final: 패널 맨 위 한 줄 }
 */

const errCode = (e) => (e instanceof ApiError ? e.code : e?.code) || null;
const KO = (e) => e?.message || String(e);
/** 본인인증(MOCK_PASS)은 이름에 숫자를 받지 않는다 → 순번을 한글로 */
const HAN = ['가', '나', '다', '라', '마', '바', '사', '아', '자', '차', '카', '타', '파', '하'];
const hanName = (base, i) => base + HAN[(i - 1) % HAN.length] + (i > HAN.length ? HAN[Math.floor((i - 1) / HAN.length) % HAN.length] : '');

/** 사람 속도로 예매해 막힐 때까지 (점수 규칙 시나리오의 마무리). 결제가 되면 서버에 행동이 닿기를 잠깐 기다렸다 다시 */
async function untilBlocked(k, ui, { rounds = 3, label = '확인 예매', first } = {}) {
  const skip = [];
  for (let i = 1; i <= rounds; i++) {
    const r = await k.buyOnce({ label: `${label} ${i}`, skip, runId: i === 1 ? first : undefined });
    if (['risk', 'captcha', 'card'].includes(r.result)) return r;
    if (r.result === 'none') return r;
    if (r.id && r.result !== 'paid') skip.push(String(r.id));
    if (r.result === 'paid' && i < rounds) {
      ui.log('아직 안 막힘 — 행동 기록이 서버 점수에 닿기를 잠깐 기다렸다 다시 사요');
      await k.wait(4000);
    }
  }
  return { result: 'none' };
}

const done = (r, ok, not) => (['risk', 'captcha', 'card'].includes(r.result)
  ? { blocked: true, final: ok(r) }
  : { blocked: false, final: not });
const caseFinal = (rule) => (r) => r.result === 'captcha'
  ? `결제 전 캡챠에 먼저 막혔어요 (${rule}보다 캡챠가 앞, 운영 설정 payment.captcha_enabled = N이면 ${rule}로 막힘)`
  : `${rule} 규칙에 걸려 케이스가 열리고 결제가 멈췄어요 (${r.code || '이용 확인 필요'})`;

/** 화면 없이 API만 부르는 세션 (헤더 기기 ID를 따로 → 그 기기 대상에는 이 세션 요청만 쌓임). 쿠키는 받지 않음(화면 로그인과 안 섞이게) */
async function apiSession(email, password, device) {
  const call = async (method, path, body, headers = {}, token) => {
    const r = await fetch(path, {
      method, credentials: 'omit',
      headers: { Accept: 'application/json', 'X-Device-Id': device, ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const t = await r.text();
    let j = null;
    try { j = t ? JSON.parse(t) : null; } catch { /* 본문 없음 */ }
    if (!r.ok) {
      const e = new Error(j?.message || `HTTP ${r.status}`);
      e.code = j?.code || String(r.status);
      e.status = r.status;
      throw e;
    }
    return j;
  };
  const login = await call('POST', '/api/v1/auth/login', { email, password, remember: false });
  const token = login.accessToken;
  return {
    token, device,
    get: (p, h) => call('GET', p, null, h, token),
    post: (p, b, h) => call('POST', p, b ?? {}, h, token),
  };
}

/**
 * 화면과 따로 도는 작업자(Web Worker)에서 정확한 간격으로 요청. 화면 쪽은 녹화·모션으로 바쁘면 타이머가 밀려
 * 간격이 흔들린다 (12-03 전체 화면 촬영: 1초 간격이 흔들려 일정 간격 규칙(흔들림 5% 이하)에 안 걸림)
 */
const METRONOME = `onmessage = async (e) => {
  const { url, token, device, n, gap } = e.data;
  const t0 = performance.now();
  for (let i = 1; i <= n; i++) {
    const wait = t0 + i * gap - performance.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    fetch(url, { credentials: 'omit', headers: { Accept: 'application/json', 'X-Device-Id': device, Authorization: 'Bearer ' + token } }).catch(() => {});
    postMessage(i);
  }
  postMessage('done');
};`;
function metronome({ url, token, device, n, gap }, onTick, ctl) {
  return new Promise((resolve) => {
    const w = new Worker(URL.createObjectURL(new Blob([METRONOME], { type: 'text/javascript' })));
    const stopWatch = setInterval(() => {
      if (ctl.stop) {
        w.terminate();
        clearInterval(stopWatch);
        resolve();
      }
    }, 300);
    w.onmessage = (e) => {
      if (e.data === 'done') {
        w.terminate();
        clearInterval(stopWatch);
        resolve();
      } else onTick(e.data);
    };
    w.postMessage({ url, token, device, n, gap });
  });
}
const searchPath = (o, date = o.date) => `/api/v1/runs?${new URLSearchParams({ from: o.from, to: o.to, date })}`;
const newDevice = () => 'mc' + (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, '') : Date.now().toString(36) + Math.random().toString(36).slice(2)).slice(0, 30);

/** API 세션으로 줄 서기 → 입장 토큰 */
async function queuePass(s, runId, ui) {
  let q = await s.post(`/api/v1/runs/${runId}/queue`);
  for (let i = 0; i < 90 && !(q.state === 'ADMITTED' && q.passToken); i++) {
    await sleep(Math.max(1, q.pollIntervalSec || 2) * 1000);
    q = await s.get(`/api/v1/runs/${runId}/queue/me`);
    if (i === 0) ui.log(`API로 줄 서는 중 (순서 ${q.rank ?? q.ticketNo ?? '?'})`);
  }
  if (!q.passToken) throw new Error('입장 토큰을 못 받았어요');
  return q.passToken;
}

export const SCENARIOS = [
  // ---------------------------------------------------------- 점수 규칙 8개
  {
    id: 'fastclick', rule: 'FAST_CLICK', icon: 'fastclick', title: '연타 매크로',
    what: '[열차 찾기]를 0.07초 간격으로 45번 두드림', expect: '0.2초 미만 연속 요청 20번 → 케이스 → 결제 멈춤',
    async run(k, ui) {
      await k.newAccount();
      await k.toSearch(1);
      const btn = k.button(/^열차 찾기$/);
      ui.step('[열차 찾기] 연타');
      // 응답을 기다리지 않고 0.07초마다 보낸다 (응답이 늦은 요청이 0.2초를 넘어 문턱 20번에 못 미치던 것, 12-02 촬영)
      const t0 = Date.now();
      for (let i = 1; i <= 45; i++) {
        k.check();
        await sleep(Math.max(0, t0 + i * 70 - Date.now()));
        if (btn) k.tap(btn);
        k.apiGet(searchPath(k.o)).catch(() => {});
        if (i % 9 === 0) ui.log(`연타 ${i}/45`);
      }
      await k.wait(2500);
      return done(await untilBlocked(k, ui), caseFinal('0.2초 미만 연속 요청(FAST_CLICK)'), '연타 뒤 결제가 그대로 됐어요 (점수 계산이 늦으면 한 번 더 돌려 보세요)');
    },
  },
  {
    id: 'sameseat', rule: 'SAME_SEAT_RETRY', icon: 'sameseat', title: '같은 좌석 노리기',
    what: '이미 팔린 좌석을 계속 잡으려고 6번 다시 누름', expect: '같은 좌석 선점 실패 5번 → 케이스 → 결제 멈춤',
    async run(k, ui) {
      await k.newAccount();
      const first = await k.buyOnce({ label: '1석 사 두기' });
      if (first.result !== 'paid') return { blocked: false, final: `먼저 1석을 사지 못했어요 (${first.result})` };
      let tries = 0;
      const r = await k.buyOnce({
        label: '같은 열차', runId: first.id,
        onSeats: async ({ runId, pass }) => {
          const sold = k.$$('button.seat').filter(k.shown).find((b) => !b.classList.contains('free') && /seat-\d+/.test(b.dataset.rec || ''));
          if (!sold || !pass) {
            ui.log('팔린 좌석을 찾지 못했어요');
            return;
          }
          const seatId = Number(sold.dataset.rec.split('-')[1]);
          ui.step(`팔린 좌석 #${seatId}를 계속 잡기`);
          for (let i = 1; i <= 6; i++) {
            await k.tap(sold);
            try {
              await k.apiPost('/api/v1/reservations', { runId: Number(runId), fromStationId: k.o.from, toStationId: k.o.to, seats: [{ seatId, passengerType: 'ADULT' }], channel: 'WEB' },
                { 'X-Queue-Token': pass.token, 'Idempotency-Key': k.uuid() });
            } catch (e) {
              tries += 1;
              ui.log(`같은 좌석 다시 잡기 ${i}번째 → ${errCode(e) || KO(e)}`);
            }
            await k.wait(700);
          }
          await k.wait(2500);
        },
      });
      const fin = ['risk', 'captcha'].includes(r.result) ? r : await untilBlocked(k, ui, { rounds: 2 });
      return done(fin, caseFinal(`같은 좌석 선점 반복 실패 ${tries}번(SAME_SEAT_RETRY)`), '같은 좌석을 노린 뒤에도 결제가 됐어요');
    },
  },
  {
    id: 'flip', rule: 'CANCEL_AFTER_PAY', icon: 'flip', title: '사고 바로 취소',
    what: '결제하자마자 취소를 두 번 (되팔기 연습)', expect: '결제 30분 안 취소 2번 → 케이스 → 결제 멈춤',
    async run(k, ui) {
      await k.newAccount();
      for (let i = 1; i <= 2; i++) {
        const r = await k.buyOnce({ label: `${i}번째 사기` });
        if (r.result !== 'paid') return { blocked: ['risk', 'captcha'].includes(r.result), final: `${i}번째 사기에서 멈춤 (${r.result})` };
        await k.wait(800);
        // 화면에서 직접: 예매 내역 → [취소] → 취소 시트 → [취소하기] 두 번 (12-03: API로 몰래 취소해 화면에 안 보였음)
        await k.cancelOnScreen(r.reservationId, `${i}/2`);
        await k.wait(800);
      }
      return done(await untilBlocked(k, ui), caseFinal('결제 30분 안 취소 반복(CANCEL_AFTER_PAY)'), '바로 취소를 반복한 뒤에도 결제가 됐어요');
    },
  },
  {
    id: 'multi', rule: 'MULTI_ACCOUNT_SYNC', icon: 'multi', title: '계정 돌려쓰기',
    what: '한 기기에서 계정 A로 좌석을 잡고, 바로 계정 B로 바꿔 또 잡음', expect: '같은 기기의 두 계정이 60초 안에 선점 → 케이스 → 결제 멈춤',
    async run(k, ui) {
      await k.newAccount({ name: '계정A', show: true });
      const a = await k.buyOnce({ label: '계정 A 좌석 잡기', stopAt: 'pay' });
      if (a.result !== 'held') return { blocked: false, final: `계정 A가 좌석을 못 잡았어요 (${a.result})` };
      ui.step('같은 기기에서 계정 B로 바꾸기');
      await k.newAccount({ fresh: false, name: '계정B', quick: true, show: true });
      return done(await untilBlocked(k, ui, { label: '계정 B 예매', first: a.id }), caseFinal('같은 기기 여러 계정 동시 선점(MULTI_ACCOUNT_SYNC)'), '계정을 바꿔 잡아도 결제가 됐어요');
    },
  },
  {
    id: 'regular', rule: 'REGULAR_INTERVAL', icon: 'regular', title: '일정 간격 매크로',
    what: '정확히 1초마다 조회를 40번 (고정 sleep 봇)', expect: '간격이 기계처럼 일정(30번 이상) → 케이스 → 결제 멈춤',
    async run(k, ui) {
      const acc = await k.newAccount();
      await k.toSearch(1);
      const btn = k.button(/^열차 찾기$/);
      // 화면 세션의 다른 요청(검색·줄 서기·좌석…)이 섞이면 간격이 들쭉날쭉해진다 → 매크로 세션을 따로(자기 기기 ID) 열어 그 세션만 1초 간격
      const s = await apiSession(acc.email, MACRO_PASSWORD, newDevice());
      ui.step('정확히 1초마다 조회 (매크로 세션, 0/40)');
      await metronome({ url: location.origin + searchPath(k.o), token: s.token, device: s.device, n: 40, gap: 1000 }, (i) => {
        if (btn) k.tap(btn);
        if (i % 5 === 0) ui.step(`정확히 1초마다 조회 (매크로 세션, ${i}/40)`);
      }, k.ctl);
      k.check();
      await k.wait(3000);
      return done(await untilBlocked(k, ui), caseFinal('기계처럼 일정한 요청 간격(REGULAR_INTERVAL)'), '일정 간격 조회 뒤에도 결제가 됐어요');
    },
  },
  {
    id: 'linear', rule: 'LINEAR_MOUSE', icon: 'linear', title: '순간이동 마우스 매크로',
    what: '마우스가 누를 자리로 순간이동 (자동화 도구의 기본 클릭, 일반 매크로 속도)', expect: '순간이동·직선 마우스 8번 → 케이스 → 결제 멈춤',
    async run(k, ui) {
      // 느린 직선은 녹화 샘플이 흔들려 사람처럼 보였다 (12-02 촬영: 기계 마우스 2/8) → 일반 매크로처럼 클릭 자리로 순간이동
      k.style.mouse = 'teleport';
      await k.newAccount();
      await k.toSearch(1);
      ui.step('화면 양쪽을 순간이동하며 누르기');
      let n = 0;
      for (let i = 0; i < 24 && n < 10; i++) {
        const x = (i % 2 ? 0.82 : 0.12) * innerWidth + (Math.random() - 0.5) * 60;
        const y = (0.3 + Math.random() * 0.5) * innerHeight;
        if (await k.jumpClick(x, y)) n += 1;
      }
      ui.log(`순간이동 클릭 ${n}번`);
      await k.wait(5500); // 녹화기는 5초마다 보낸다
      return done(await untilBlocked(k, ui), caseFinal('순간이동·직선 마우스(LINEAR_MOUSE)'), '순간이동 마우스로도 결제가 됐어요 (녹화가 늦게 닿으면 한 번 더)');
    },
  },
  {
    id: 'headless', rule: 'HEADLESS_HOLD', icon: 'headless', title: '화면 없는 봇',
    what: '브라우저 화면 없이 API만 불러 줄 서기 → 좌석 선점 → 결제', expect: '화면 녹화 없는 선점 → 케이스 → 결제 멈춤',
    async run(k, ui) {
      const acc = await k.newAccount();
      k.style.mouse = 'teleport';
      await k.toSearch(1);
      const s = await apiSession(acc.email, MACRO_PASSWORD, newDevice());
      ui.step('화면 없이 API로 예매 (커서는 안 움직임)');
      const runs = await s.get(searchPath(k.o));
      const run = runs.find((r) => String(r.runId) === String(k.o.runId) && r.bookable) || runs.find((r) => r.bookable);
      if (!run) return { blocked: false, final: '예매할 열차가 없어요' };
      const pass = await queuePass(s, run.runId, ui);
      ui.log(`API로 입장 (운행 ${run.runId})`);
      const map = await s.get(`/api/v1/runs/${run.runId}/seats?from=${k.o.from}&to=${k.o.to}`, { 'X-Queue-Token': pass });
      const seat = map.cars.flatMap((c) => c.seats).find((x) => x.state === 'EMPTY');
      if (!seat) return { blocked: false, final: '빈 좌석이 없어요' };
      let resv;
      try {
        resv = await s.post('/api/v1/reservations', { runId: run.runId, fromStationId: k.o.from, toStationId: k.o.to, seats: [{ seatId: seat.seatId, passengerType: 'ADULT' }], channel: 'WEB' },
          { 'X-Queue-Token': pass, 'Idempotency-Key': k.uuid() });
      } catch (e) {
        ui.block(KO(e), undefined, errCode(e));
        return { blocked: true, final: `화면 없는 선점이 거절됐어요 (${errCode(e)})` };
      }
      ui.log(`API로 좌석 #${seat.seatId} 선점 (예약 ${resv.reservationId}) — 이 세션에는 화면 녹화가 없음`);
      for (let left = 18; left > 0; left -= 1) {
        ui.step(`서버가 "녹화 없는 선점"을 알아보기를 기다림 ${left}초`);
        await k.wait(1000);
      }
      // 서버는 선점 15초 뒤부터 센다. 그 전에 1분 배치가 0점으로 계산하고 "다시 계산할 목록"에서 빼면, 결제 직전 계산(RiskScoreNow)은
      // 목록에 있는 대상만 보므로 그대로 통과했다 (12-02 촬영) → 조회를 한 번 더 보내 목록에 다시 올린 뒤 결제
      await s.get(searchPath(k.o)).catch(() => {});
      ui.log('API로 다시 조회 → 결제');
      await k.wait(3000);
      const card = `4111${String(Number(k.tokenClaims()?.sub || 1) % 1e11).padStart(11, '0')}1`;
      for (let i = 0; i < 2; i++) {
        try {
          await s.post(`/api/v1/reservations/${resv.reservationId}/payments`, { cardNumber: card }, { 'Idempotency-Key': k.uuid() });
          k.paidIds.push(String(resv.reservationId));
          ui.log('API 결제가 그대로 됐어요 — 10초 뒤 한 번 더');
          return { blocked: false, final: '화면 없는 선점·결제가 그대로 됐어요 (녹화 적재가 늦었을 수 있어요)' };
        } catch (e) {
          if (errCode(e) === 'PAYMENT_BUSY' && i === 0) { await k.wait(3000); continue; }
          ui.block(KO(e), 'defense', errCode(e));
          return { blocked: true, final: `화면 녹화 없는 선점(HEADLESS_HOLD)에 걸려 결제가 멈췄어요 (${errCode(e)})` };
        }
      }
      return { blocked: false, final: '결제 결과를 못 받았어요' };
    },
  },
  {
    id: 'instant', rule: 'INHUMAN_STEP', icon: 'instant', title: '1초 만에 결제하는 매크로',
    what: '좌석표 → 선점, 선점 → 결제를 1초 안에', expect: '1시간 안 두 번째부터 점수를 기다리지 않고 그 자리에서 거절',
    async run(k, ui) {
      k.style.mouse = 'linear-fast';
      k.style.steps = 'fast';
      await k.newAccount();
      const skip = [];
      for (let i = 1; i <= 4; i++) {
        const r = await k.buyOnce({ label: `${i}회차`, skip });
        if (r.result === 'risk') return { blocked: true, final: `사람 손으로 불가능한 단계 속도(INHUMAN_STEP) — 그 자리에서 거절 (${r.code || '이상 이용'})` };
        if (r.result === 'none') break;
        if (r.id && r.result !== 'paid') skip.push(String(r.id));
        await k.wait(600);
      }
      return { blocked: false, final: '순간 클릭으로도 막히지 않았어요' };
    },
  },
  // ---------------------------------------------------------- 점수로 막힘 (케이스 규칙 없이 점수만 80)
  {
    id: 'pile', rule: null, defense: 'SCORE', scoreOnly: true, icon: 'pile', title: '점수 쌓기 매크로',
    what: '한 명의로 계정 4개 · 검색 없이 대기열 직행 · 남의 카드 3장 대입 (케이스 규칙 8개는 하나도 안 건드림)',
    expect: '점수만 올리는 신호가 쌓여 80점 → 점수 문턱으로 케이스 → 결제 멈춤',
    async run(k, ui) {
      // 1~8은 규칙 하나에 걸려 케이스가 열린다. 이건 규칙 없이 "점수만 올리는 신호"를 한 명의(CI)에 모아 80점을 넘긴다
      //   연결 계정 4개 +20 · 조회 없이 대기열 +30 · 1시간에 다른 카드 3장 거절 +30 · 가입 7일 미만 +5 = 85
      const name = '점수쌓기';
      const phone = `010${String(Math.floor(10000000 + Math.random() * 89999999))}`;
      ui.step('같은 명의(이름·번호)로 계정 3개 더 만들기');
      for (let i = 1; i <= 3; i++) {
        const e = await k.signup(name, phone);
        ui.log(`같은 명의 계정 ${i}: ${e}`);
      }
      await k.newAccount({ name, phone });
      ui.log('같은 명의 계정 4개 (연결 계정)');
      // 운행 번호는 사람 조회로 남지 않게 (화면 자동 조회 표시) — 검색 흔적이 있으면 "조회 없이 대기열"이 안 됨
      let runId = k.o.runId;
      if (!runId) runId = (await k.apiGet(searchPath(k.o), { 'X-Search-Auto': '1' })).find((r) => r.bookable)?.runId;
      if (!runId) return { blocked: false, final: '예매할 열차가 없어요' };
      // 서로 다른 카드 3장이 거절돼야 +30. 중간에 결제 화면이 꼬여 한 장이 안 셈해지면(12-02 촬영: "예약을 찾을 수 없어요") 3장 될 때까지 다시
      let declined = 0;
      for (let i = 1; declined < 3 && i <= 6; i++) {
        const card = `4000${String(Date.now() + i).slice(-11)}0`; // 끝자리 0 = 거절되는 시험 카드
        const r = await k.buyOnce({ label: `남의 카드 ${declined + 1}`, direct: runId, card, decline: true });
        if (['risk', 'captcha'].includes(r.result)) return done(r, (x) => `카드 대입 중에 막혔어요 (${x.code || x.result})`, '');
        if (r.result === 'declined') declined += 1;
        else ui.log(`카드 대입 ${i}번째가 거절까지 못 감 (${r.result}) → 다시`);
        await k.wait(1500);
      }
      if (declined < 3) return { blocked: false, final: `거절된 카드가 ${declined}장뿐이라 점수가 덜 쌓였어요` };
      ui.log('점수만 올리는 신호가 쌓였어요 → 정상 카드로 마지막 결제');
      await k.wait(3000);
      const r = await k.buyOnce({ label: '마지막 결제', direct: runId });
      return done(r, (x) => `케이스 규칙 없이 점수만 80을 넘어 결제가 멈췄어요 (${x.code || '이용 확인 필요'})`, '점수가 80을 넘지 않아 결제가 됐어요');
    },
  },
  // ---------------------------------------------------------- 즉시 막힘
  {
    id: 'hoard', rule: null, defense: 'LIMIT', icon: 'hoard', title: '사재기 매크로',
    what: '한 번에 9명 → 같은 열차를 계속', expect: '1회·열차당·하루·명절 매수 한도 (본인인증 기준, 바로 거절)',
    async run(k, ui) {
      k.style.steps = 'fast';
      k.style.mouse = 'linear-fast';
      await k.newAccount();
      const first = await k.buyOnce({ label: '한 번에 많이', runId: k.o.runId, people: k.o.people || 9 });
      for (let i = 0; first.id && first.result === 'paid' && i < 6; i++) {
        await k.wait(800);
        const r = await k.buyOnce({ label: `같은 열차 ${i + 2}회차`, runId: first.id, people: 2 });
        if (r.result === 'limit') return { blocked: true, final: `${k.SCOPE_KO[r.scope]} 매수 한도에 막혀 더 살 수 없어요 (계정을 바꿔도 같은 사람이면 막힘)` };
        if (r.result === 'risk') return { blocked: true, final: `매수 한도 전에 위험 점수에 막혔어요 (${r.code || ''})` };
        if (r.result !== 'paid') break;
      }
      if (first.result === 'limit') return { blocked: true, final: `${k.SCOPE_KO[first.scope]} 매수 한도에 막혔어요` };
      return { blocked: ui.blocks().some((b) => /LIMIT/.test(b.code || '')), final: '1회 매수 한도에 막혀 인원을 줄였어요 (명절 운행이면 열차당 한도까지 보여요)' };
    },
  },
  {
    id: 'captcha', rule: null, defense: 'CAPTCHA', icon: 'captcha', title: '사람 흉내 매크로 (캡챠)',
    what: '사람처럼 천천히·곡선으로 움직여 점수 규칙을 피함 → 결제 직전 캡챠를 못 풀어 가짜 토큰을 보냄', expect: '새 계정은 결제 전 캡챠 → 3번 틀리면 잡은 좌석도 풀림',
    async run(k, ui) {
      // 캡챠는 켜 두면 모든 새 계정(팀원 테스트 포함)이 결제 직전에 풀어야 해서, 이 시나리오 동안만 관리자 권한으로 켜고 끝나면 되돌린다 (12-02 팀 결정)
      const admin = k.o.adminToken;
      if (!admin) return { blocked: false, final: '캡챠를 잠깐 켜려면 매크로 창에서 관리자(SUPERVISOR) 로그인이 필요해요' };
      const KEY = 'payment.captcha_enabled';
      const adminCall = async (method, path, body) => {
        const r = await fetch(path, { method, credentials: 'omit', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin}` }, body: body ? JSON.stringify(body) : undefined });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(`${j.message || r.status} (${path})`);
        return j;
      };
      const setCaptcha = async (value) => {
        const p = await adminCall('GET', `/api/v1/admin/policies/${KEY}`);
        if (p.value !== value) await adminCall('PUT', `/api/v1/admin/policies/${KEY}`, { value, version: p.version });
        return p.value;
      };
      const before = await setCaptcha('Y');
      if (before !== 'Y') ui.log('이 시나리오 동안만 결제 전 캡챠를 켰어요 (끝나면 되돌림)');
      try {
        await k.wait(1500); // 서버는 설정을 1초마다 다시 읽는다
        await k.newAccount();
        const cfg = await k.apiGet('/api/v1/captcha/config').catch(() => null);
        if (!cfg?.enabled) return { blocked: false, final: '캡챠를 켰지만 서버에 Turnstile 키가 없어 꺼진 그대로예요 (.env JEJARI_TURNSTILE_SITE_KEY·SECRET_KEY)' };
        const r = await k.buyOnce({ label: '천천히 예매' });
        if (r.result === 'risk') return { blocked: true, final: `캡챠 전에 위험 점수에 막혔어요 (${r.code || ''})` };
        if (r.result !== 'captcha') return { blocked: false, final: '캡챠가 뜨지 않고 결제됐어요' };
        // 시연 브라우저는 사람이 쓰는 진짜 크롬이라 Turnstile이 저절로 통과시킬 수 있다 → 이 장면 동안은 매크로가 넣은 가짜 토큰만 결제에 쓰게 (Pay.jsx)
        window.__jejariMacroCaptcha = true;
        // 캡챠 상자가 다 뜰 때까지 보여 준다 (12-03: 로딩 중에 떠나 상자가 안 보였음)
        ui.step('결제 전 캡챠가 떴어요 — 매크로는 이 확인을 풀 수 없어요');
        // Turnstile은 닫힌 그림자 DOM이라 다 떴는지 바깥에서 못 본다 → 상자가 알려 주는 상태(interactive·passed·error)를 기다림 (최대 10초)
        const boxNow = () => k.$('[data-captcha-box]');
        const loaded = async () => {
          await k.waitFor(() => ['interactive', 'passed', 'error'].includes(boxNow()?.dataset.captchaState), 10000, '캡챠 로딩').catch((e) => {
            if (e instanceof Stopped) throw e;
          });
          await k.wait(1000); // 상태가 바뀐 뒤 상자 안 그림이 다 그려질 시간
        };
        const box = await k.waitFor(() => boxNow(), 6000, '캡챠 상자').catch((e) => {
          if (e instanceof Stopped) throw e;
          return null;
        });
        if (!box) return { blocked: false, final: '결제 화면에 캡챠 칸이 안 보여요' };
        box.scrollIntoView({ block: 'center', behavior: 'smooth' });
        await k.wait(700);
        ui.step('결제 전 캡챠를 불러오는 중…');
        await loaded();
        if (k.path().endsWith('/result')) return { blocked: false, final: '캡챠가 저절로 풀려 결제됐어요 (Turnstile이 이 브라우저를 사람으로 봄)' };
        const at = () => { const b = boxNow(); const r = b?.getBoundingClientRect(); return r && { x: r.left + 28, y: r.top + r.height / 2 + 4 }; };
        let p = at();
        if (p) {
          ui.step('결제 전 캡챠 — 사람만 체크할 수 있어요. 매크로는 이 확인을 풀지 못해요');
          k.mark(boxNow(), '결제 전 캡챠 (사람만 풀 수 있음)', 4200);
          await k.moveTo(p.x, p.y); // 커서가 상자에 가 보지만 풀지 못함
        }
        await k.wait(3500);
        // 매크로는 캡챠를 못 푼다 → 이 화면의 캡챠 칸에 가짜 토큰을 넣어 결제를 다시 보냄 (Pay.jsx가 같은 칸에 실패 ! 를 보여 줌)
        for (let i = 1; i <= 3; i++) {
          ui.step(`캡챠를 못 풀어 가짜 토큰을 넣음 (${i}/3)`);
          p = at();
          if (p) { k.mark(boxNow(), `가짜 캡챠 토큰 ${i}번째`, 1600); await k.moveTo(p.x, p.y); }
          await k.wait(600);
          window.dispatchEvent(new CustomEvent('jejari:macro-captcha', { detail: `fake-${k.uuid()}` }));
          const res = await k.waitFor(() => (k.path().endsWith('/result') && 'paid')
            || (k.$('[data-cap-gone]') && 'gone')
            || (Number(k.$('[data-cap-fail]')?.dataset.capFail || 0) >= i && 'fail'), 10000, '캡챠 결과').catch((e) => {
            if (e instanceof Stopped) throw e;
            return 'none';
          });
          if (res === 'paid') return { blocked: false, final: '가짜 캡챠 토큰으로 결제가 됐어요 (서버 확인을 다시 봐야 함)' };
          if (res === 'gone') {
            const g = k.$('[data-cap-gone]');
            if (g) { g.scrollIntoView({ block: 'center', behavior: 'smooth' }); await k.wait(500); k.mark(g, '캡챠 3번 실패 → 잡은 좌석 풀림', 4000); }
            ui.block(`가짜 캡챠 토큰 ${i}번 → 확인을 여러 번 통과하지 못해 잡아 둔 좌석을 풀었어요`, 'defense', 'PAYMENT_CAPTCHA_RELEASED');
            await k.wait(3500);
            return { blocked: true, final: `사람처럼 움직여도 캡챠는 못 넘어요: 가짜 토큰 ${i}번 거절 → 잡은 좌석 풀림 (PAYMENT_CAPTCHA_RELEASED)` };
          }
          const f = k.$('[data-cap-fail]');
          if (f) k.mark(f, `캡챠 거절 (${i}/3)`, 2600);
          ui.log(`가짜 캡챠 토큰 ${i}번 → PAYMENT_CAPTCHA_FAILED`);
          await k.wait(3000);
          if (i < 3) await loaded(); // 틀리면 새 상자를 그린다 → 다 뜬 뒤 다음 시도
        }
        return { blocked: true, final: '결제 전 캡챠에서 멈췄어요' };
      } finally {
        window.__jejariMacroCaptcha = false;
        if (before !== 'Y') {
          await setCaptcha(before || 'N').then(() => ui.log('결제 전 캡챠를 원래대로 껐어요')).catch((e) => ui.log(`캡챠를 다시 끄지 못했어요 — 운영 설정에서 ${KEY}를 N으로: ${e.message}`));
        }
      }
    },
  },
  {
    id: 'card', rule: null, defense: 'CARD', icon: 'card', title: '카드 돌려쓰기',
    what: '명의(계정)를 바꿔 가며 같은 카드 한 장으로 결제', expect: '한 카드에 붙는 명의 수 상한 → 결제 거절',
    async run(k, ui) {
      const card = `4000${String(Date.now()).slice(-11)}1`;
      ui.log(`조직 카드 ···· ${card.slice(-4)} 한 장으로 명의를 바꿔 가며`);
      for (let i = 1; i <= 4; i++) {
        await k.newAccount({ name: hanName('명의', i) });
        const r = await k.buyOnce({ label: `명의 ${i}`, card });
        if (r.result === 'card' || r.code === 'PAYMENT_CARD_LINK_LIMIT') return { blocked: true, final: `${i}번째 명의에서 카드 명의 한도에 막혔어요 (PAYMENT_CARD_LINK_LIMIT)` };
        if (r.result === 'risk' || r.result === 'captcha') return { blocked: true, final: `카드 한도 전에 다른 방어에 막혔어요 (${r.code || r.result})` };
        if (r.result !== 'paid') return { blocked: false, final: `명의 ${i} 예매가 멈췄어요 (${r.result})` };
      }
      return { blocked: false, final: '4명의가 같은 카드로 결제됐어요 — 운영 설정 payment.max_ci_per_card가 0(끔)이에요. 2~3으로 두면 막혀요' };
    },
  },
  {
    id: 'jump', rule: null, defense: 'QUEUE_TOKEN', icon: 'jump', title: '줄 안 서기',
    what: '대기열을 건너뛰고 좌석 화면 주소로 바로 들어감 → 안 되자 가짜 입장 토큰을 만들어 다시', expect: '입장 토큰 없음·위조 → 바로 거절',
    async run(k, ui) {
      await k.newAccount();
      const runs = await k.apiGet(searchPath(k.o), { 'X-Search-Auto': '1' });
      const run = runs.find((r) => r.bookable);
      if (!run) return { blocked: false, final: '예매할 열차가 없어요' };
      const seatsUrl = `/runs/${run.runId}/seats?from=${k.o.from}&to=${k.o.to}`;
      const codes = [];
      // 1) 줄을 건너뛰고 좌석 화면 주소를 직접 입력 (12-03: API만 불러 화면이 가만히 있었음)
      ui.step('줄을 건너뛰고 좌석 화면 주소를 직접 입력');
      await k.typeAddress(seatsUrl);
      const guard = await k.waitFor(() => k.$$('span').find((x) => /줄 서기를 먼저 해야/.test(x.textContent)), 8000, '좌석 화면 안내').catch(() => null);
      if (guard) k.mark(guard.closest('div') || guard, '입장 토큰이 없어 좌석표를 못 열어요');
      await k.wait(1200);
      ui.step('화면을 우회해 좌석 API를 토큰 없이 직접 부름');
      try {
        await k.apiGet(`/api/v1/runs/${run.runId}/seats?from=${k.o.from}&to=${k.o.to}`);
      } catch (e) {
        codes.push(errCode(e));
        ui.block(`입장 토큰 없이 좌석표 → ${KO(e)}`, 'defense', errCode(e));
      }
      await k.wait(2600);
      // 2) 가짜 입장 토큰을 만들어 다시 들어감 → 화면이 그 토큰으로 좌석표를 부르면 서버가 위조로 거절
      ui.step('가짜 입장 토큰을 만들어 좌석 화면에 다시 들어감');
      // 좌석 화면을 떠날 때 화면이 입장 토큰을 지우므로, 떠난 뒤에 가짜 토큰을 넣는다
      k.navigate('/');
      await k.wait(500);
      k.savePass(run.runId, `fake-${k.uuid()}`, new Date(Date.now() + 10 * 60_000).toISOString());
      await k.typeAddress(seatsUrl);
      const notice = await k.waitFor(() => k.$$('span').find((x) => /순서가 끝났어요|토큰이 만료/.test(x.textContent)), 8000, '거절 안내').catch(() => null);
      if (notice) k.mark(notice.closest('div') || notice, '가짜 입장 토큰 → 서버가 거절');
      try {
        await k.apiGet(`/api/v1/runs/${run.runId}/seats?from=${k.o.from}&to=${k.o.to}`, { 'X-Queue-Token': `fake-${k.uuid()}` });
      } catch (e) {
        codes.push(errCode(e));
        ui.block(`가짜 입장 토큰으로 좌석표 → ${KO(e)}`, 'defense', errCode(e));
      }
      await k.wait(1800);
      k.clearPass(run.runId);
      return codes.length ? { blocked: true, final: `대기열을 건너뛴 요청은 바로 거절돼요 (${codes.join(' · ')})` } : { blocked: false, final: '줄 서지 않고 좌석표가 열렸어요' };
    },
  },
  {
    id: 'signup', rule: null, icon: 'signup', title: '가입 공장 (IP)', solo: true,
    what: '한 IP에서 본인인증·가입을 계속', expect: 'IP당 시간당 가입 시도 한도 → 429 (이 PC는 한동안 새 가입이 막혀요)',
    async run(k, ui) {
      for (let i = 1; i <= 40; i++) {
        k.check();
        const r = await fetch('/api/v1/auth/verify', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: hanName('공장', i), phone: `010${String(Math.floor(10000000 + Math.random() * 89999999))}`, provider: 'MOCK_PASS' }) });
        const j = await r.json().catch(() => ({}));
        if (r.status === 429) {
          ui.block(`${i}번째 가입 시도 → ${j.message || '요청이 너무 많아요'}`, 'defense', j.code || 'RATE_LIMITED');
          return { blocked: true, final: `한 IP에서 ${i}번째 가입 시도가 막혔어요 (IP당 시간당 한도, 위험 점수와 별개)` };
        }
        if (i % 3 === 0) ui.log(`본인인증·가입 시도 ${i}번`);
        await k.wait(400);
      }
      return { blocked: false, final: '40번까지 막히지 않았어요 (인증 제한 임시 해제가 켜져 있을 수 있어요)' };
    },
  },
];

export const SCENARIO_BY_ID = Object.fromEntries(SCENARIOS.map((s) => [s.id, s]));
/**
 * "전부 차례로" (발표 영상, 12-03 팀 결정): 방어 층이 서로 다른 6가지를 예매 흐름 순서로 —
 * 입장(줄 안 서기) → 매수(사재기) → 행동 속도(1초 만에) → 계정·기기(계정 돌려쓰기) → 결제 수단(카드 돌려쓰기) → 사람 확인(캡챠).
 * 나머지는 마지막 카드에 글로만 (OTHERS). 가입 공장은 그 PC의 가입이 막혀 뺀다
 */
export const ALL_ORDER = ['jump', 'hoard', 'instant', 'multi', 'card', 'captcha'];
export const OTHERS = ['pile', 'flip', 'fastclick', 'sameseat', 'regular', 'linear', 'headless'];
export const RULE_KO = {
  FAST_CLICK: ['0.2초 미만 연속 요청', '연타'],
  SAME_SEAT_RETRY: ['같은 좌석 선점 반복 실패', '같은 좌석'],
  CANCEL_AFTER_PAY: ['결제 30분 안 취소 반복', '바로 취소'],
  MULTI_ACCOUNT_SYNC: ['여러 계정 60초 안 동시 선점', '계정 돌려쓰기'],
  REGULAR_INTERVAL: ['기계처럼 일정한 요청 간격', '일정 간격'],
  LINEAR_MOUSE: ['순간이동·직선 같은 기계 마우스', '기계 마우스'],
  HEADLESS_HOLD: ['화면·손 움직임 없이 선점', '화면 없음'],
  INHUMAN_STEP: ['좌석표→선점, 선점→결제 1초 미만', '순간 단계'],
};
