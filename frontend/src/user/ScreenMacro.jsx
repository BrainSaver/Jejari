import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { logout, tokenClaims } from '../api/client.js';
import { seoulToday } from '../lib/time.js';

/**
 * 화면 매크로 — 이 탭 안에서 빨간 커서가 실제 화면을 직접 눌러 예매하고, 우리 방어에 막히는 데까지 (발표 시연용, 2026-12-01).
 *
 * 서버의 봇(사재기·botrotate)은 브라우저가 없어 화면에 보여 줄 마우스가 없다. 이 매크로는 사용자가 보고 있는 바로 이 탭에서
 * 진짜 버튼을 누르므로 "매크로가 예매하는 모습"이 그대로 보이고, 공용 서버에서도 브라우저만 있으면 된다.
 *
 * 흐름 (매크로 창 → "이 화면에서 보이는 매크로" → 시작)
 *   0. 새 시험 계정(@loadtest.example.com)을 만들고 로그인 화면에 직접 입력해 로그인
 *   1. 고른 열차(명절 운행 권장)에서 한 번에 많이(기본 9명) → 화면이 "N명까지 예매할 수 있어요"로 막음 → 줄여서 결제
 *   2. 같은 열차를 또 → "살 수 있는 매수를 다 썼어요"로 막힘 (열차당·명절 한도)
 *   3. 같은 날 다른 열차를 빠르게 계속 산다 → 사람 손으로 불가능한 속도·직선 마우스가 위험 점수에 잡혀 케이스가 열리면
 *      결제 직전 "이용 확인이 필요해요"(본인 재확인) 또는 결제·선점 차단으로 최종 막힘 (위험 점수 배치는 1분마다)
 *
 * 커서는 직선·일정 속도로 움직이고 진짜 mousemove·click 이벤트를 보낸다 → 화면 녹화(recorder)에 기계적인 움직임으로 남는다.
 * 캡챠가 켜져 있으면 결제 직전에 막히므로 시연 때는 운영 설정 payment.captcha_enabled = N.
 */
export const SCREEN_MACRO_EVENT = 'jejari:screen-macro';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nextDay = (iso) => {
  const d = new Date(`${iso}T12:00:00+09:00`);
  d.setDate(d.getDate() + 1);
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Seoul' });
};
class Stopped extends Error {}

export default function ScreenMacro() {
  const navigate = useNavigate();
  const [run, setRun] = useState(null); // {status: running|blocked|done|stopped|error, step, lines[], blocks[], final}
  const ctl = useRef({ stop: false });

  useEffect(() => {
    const onStart = (e) => {
      if (run?.status === 'running') return;
      ctl.current = { stop: false };
      const state = { status: 'running', step: '준비', lines: [], blocks: [], final: null, opts: e.detail };
      setRun(state);
      engine(e.detail, navigate, ctl.current, (patch) => setRun((r) => ({ ...r, ...patch(r) })));
    };
    window.addEventListener(SCREEN_MACRO_EVENT, onStart);
    return () => window.removeEventListener(SCREEN_MACRO_EVENT, onStart);
  }, [run?.status, navigate]);

  if (!run) return null;
  const done = run.status !== 'running';
  return (
    <div className={'sm-panel ' + run.status} role="status" aria-live="polite">
      <div className="sm-head">
        <b>🤖 화면 매크로</b>
        <span className="sm-step">{run.status === 'running' ? run.step : run.status === 'blocked' ? '막혔어요' : run.status === 'stopped' ? '멈춤' : run.status === 'error' ? '오류' : '끝'}</span>
        {done
          ? <button type="button" onClick={() => { removeCursor(); setRun(null); }}>닫기</button>
          : <button type="button" onClick={() => { ctl.current.stop = true; }}>멈추기</button>}
      </div>
      {run.final && <div className="sm-final">🛑 {run.final}</div>}
      {done && run.memberId && (
        <a className="sm-replay" href={`/admin/cases?member=${encodeURIComponent(run.memberId)}`} target="_blank" rel="noopener">
          ▶ 관리자 화면에서 이 매크로의 녹화 다시 보기
        </a>
      )}
      {run.blocks.length > 0 && (
        <ul className="sm-blocks">
          {run.blocks.map((b, i) => <li key={i}>막힘 {i + 1} · {b}</li>)}
        </ul>
      )}
      <ol className="sm-log">{run.lines.slice(-7).map((l, i) => <li key={i}>{l}</li>)}</ol>
    </div>
  );
}

// ------------------------------------------------------------ 커서

const CURSOR_ID = '__screen_macro_cursor';
let pos = { x: 40, y: 40 };
function cursor() {
  let c = document.getElementById(CURSOR_ID);
  if (!c) {
    c = document.createElement('div');
    c.id = CURSOR_ID;
    c.innerHTML = '<span>MACRO</span>';
    document.body.appendChild(c);
  }
  return c;
}
function removeCursor() {
  document.getElementById(CURSOR_ID)?.remove();
}
function place(x, y) {
  const c = cursor();
  c.style.transform = `translate(${x}px, ${y}px)`;
}

// ------------------------------------------------------------ 엔진

async function engine(o, navigate, ctl, patch) {
  const log = (line) => patch((r) => ({ lines: [...r.lines, `${new Date().toLocaleTimeString('ko-KR', { hour12: false })} ${line}`] }));
  const step = (s) => {
    patch(() => ({ step: s }));
    log(s);
  };
  const block = (text) => {
    patch((r) => ({ blocks: [...r.blocks, text] }));
    log(`⛔ 막힘: ${text}`);
  };
  const check = () => {
    if (ctl.stop) throw new Stopped();
  };
  const speed = o.speed === 'show' ? 0.9 : 2.6; // px/ms. 빠르게 = 사람이 따라 하기 어려운 속도 (탐지되는 쪽)
  const pause = o.speed === 'show' ? 450 : 60;

  /** 직선·일정 속도로 움직이며 진짜 mousemove를 보낸다 (화면 녹화에 기계적인 궤적으로 남음) */
  const moveTo = async (x, y) => {
    const dx = x - pos.x;
    const dy = y - pos.y;
    const dist = Math.hypot(dx, dy);
    const ms = Math.max(40, dist / speed);
    const steps = Math.max(4, Math.round(ms / 16));
    for (let i = 1; i <= steps; i++) {
      check();
      const px = pos.x + (dx * i) / steps;
      const py = pos.y + (dy * i) / steps;
      place(px, py);
      (document.elementFromPoint(px, py) || document.body).dispatchEvent(
        new MouseEvent('mousemove', { bubbles: true, clientX: px, clientY: py, view: window }));
      await sleep(ms / steps);
    }
    pos = { x, y };
  };
  const click = async (el, what) => {
    check();
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    await sleep(o.speed === 'show' ? 250 : 40);
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    await moveTo(x, y);
    const c = cursor();
    c.classList.add('down');
    const opts = { bubbles: true, cancelable: true, clientX: x, clientY: y, view: window, detail: 1, pointerType: 'mouse' };
    el.dispatchEvent(new PointerEvent('pointerdown', opts));
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    el.dispatchEvent(new PointerEvent('pointerup', opts));
    el.dispatchEvent(new MouseEvent('mouseup', opts));
    el.dispatchEvent(new PointerEvent('click', opts));
    setTimeout(() => c.classList.remove('down'), 140);
    if (what) log(`클릭: ${what}`);
    await sleep(pause);
  };
  const type = async (el, text) => {
    await click(el);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    for (let i = 1; i <= text.length; i++) {
      check();
      setter.call(el, text.slice(0, i));
      el.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(o.speed === 'show' ? 45 : 8);
    }
  };
  /** 화면이 바뀔 때까지 (조건 함수가 값을 돌려줄 때까지) */
  const waitFor = async (fn, ms, what) => {
    const until = Date.now() + ms;
    for (;;) {
      check();
      const v = fn();
      if (v) return v;
      if (Date.now() > until) throw new Error(`${what}을(를) 기다리다 시간이 지났어요`);
      await sleep(100);
    }
  };
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const button = (re, root = document) => $$('button', root).find((b) => re.test(b.textContent.trim()));
  const path = () => window.location.pathname;
  const alertText = () => $$('[role=alert]').map((a) => a.textContent.trim()).filter(Boolean).pop();

  try {
    cursor();
    place(pos.x, pos.y);

    // 0. 새 시험 계정 + 화면으로 로그인
    step('새 시험 계정 만드는 중');
    const tag = Date.now().toString(36).slice(-6);
    const email = `screen${tag}@loadtest.example.com`;
    const password = `Zq9!${tag}Mc#7vL2`;
    const phone = `010${String(Math.floor(10000000 + Math.random() * 89999999))}`.replace(/0000$/, '1234');
    const post = async (url, body) => {
      const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(`${j.message || r.status} (${url.split('/').pop()})`);
      return j;
    };
    const v = await post('/api/v1/auth/verify', { name: '화면매크로', phone, provider: 'MOCK_PASS' });
    await post('/api/v1/auth/signup', { verificationToken: v.verificationToken, email, password });
    log(`계정 ${email}`);
    await logout().catch(() => {});
    navigate('/login?next=/');
    step('로그인');
    const em = await waitFor(() => $('#em'), 10000, '로그인 화면');
    await type(em, email);
    await type($('#pw'), password);
    await click(button(/^로그인$/), '로그인');
    await waitFor(() => !path().startsWith('/login'), 15000, '로그인');
    patch(() => ({ memberId: tokenClaims()?.sub || null }));

    const buyOnce = async (runId, people, label, skip = [], date = o.date) => {
      // 검색 → 열차 카드의 [예매하기]
      step(`${label}: 열차 검색 (${people}명)`);
      // 오늘이 아니면 0시부터 (검색 화면은 오늘이면 지금 시각부터 보여 줌)
      navigate('/', { state: { q: { from: o.from, to: o.to, date, ...(date === seoulToday() ? {} : { time: '00:00' }), adult: String(people) } } });
      // 결과가 그려질 때까지 (열차 카드나 "열차가 없어요")
      await waitFor(() => $('[data-run-id]') || /조건에 맞는 열차가 없어요/.test(document.body.textContent), 15000, '열차 목록');
      await sleep(300);
      const card = runId ? $(`[data-run-id="${runId}"]`) : $$('[data-run-id]').find((c) => !skip.includes(c.dataset.runId) && button(/^예매하기$/, c));
      if (!card) {
        log(`${date}에는 더 살 열차가 없어요`);
        return { id: null, result: 'none' };
      }
      const id = card.dataset.runId;
      const go = button(/^예매하기$/, card);
      if (!go) {
        block(`이 열차는 지금 예매할 수 없어요 (${card.textContent.replace(/\s+/g, ' ').slice(0, 40)}…)`);
        return { id, result: 'blocked' };
      }
      await click(go, `${id}번 운행 예매하기`);
      step(`${label}: 줄 서는 중`);
      await waitFor(() => path().startsWith(`/runs/${id}/seats`) || alertText(), 180000, '줄 서기');
      if (!path().startsWith(`/runs/${id}/seats`)) {
        block(alertText());
        return { id, result: 'blocked' };
      }
      // 좌석: 구매 한도를 받을 때까지 잠깐
      step(`${label}: 좌석 고르기`);
      await waitFor(() => $('button.seat'), 15000, '좌석표');
      await sleep(700);
      const holdBtn = () => button(/좌석 잡기|석 더 골라|명까지 예매할 수 있어요|매수를 다 썼어요/);
      let hb = await waitFor(holdBtn, 5000, '좌석 잡기 버튼');
      if (/매수를 다 썼어요/.test(hb.textContent)) {
        await moveTo(hb.getBoundingClientRect().left + 40, hb.getBoundingClientRect().top + 20);
        block(`${hb.textContent.trim()} — 열차당·명절 매수 한도`);
        return { id, result: 'limit' };
      }
      if (/명까지 예매할 수 있어요/.test(hb.textContent)) {
        await moveTo(hb.getBoundingClientRect().left + 40, hb.getBoundingClientRect().top + 20);
        block(`${people}명은 안 됨: "${hb.textContent.trim()}" — 1회 매수 한도`);
        const minus = $$('button[aria-label$="한 명 빼기"]')[0];
        for (let i = 0; i < 9 && /명까지 예매할 수 있어요/.test(holdBtn()?.textContent || ''); i++) await click(minus, i ? null : '인원 줄이기');
      }
      const need = Number((holdBtn().textContent.match(/(\d+)석 더/) || [])[1] || 0);
      const free = $$('button.seat.free').slice(0, need);
      if (free.length < need) {
        block('이 호차에 빈 좌석이 모자라요');
        return { id, result: 'blocked' };
      }
      for (const s of free) await click(s, null);
      log(`좌석 ${need}석 고름`);
      hb = holdBtn();
      await click(hb, '이 좌석 잡기');
      await waitFor(() => path().startsWith('/pay/') || (path().includes('/seats') && alertText()), 20000, '좌석 잡기');
      if (!path().startsWith('/pay/')) {
        block(alertText());
        return { id, result: 'blocked' };
      }
      // 결제
      step(`${label}: 결제`);
      const pay = await waitFor(() => button(/결제하기$/), 15000, '결제 화면');
      await click(pay, '결제하기');
      await waitFor(() => path().endsWith('/result') || alertText(), 30000, '결제');
      if (!path().endsWith('/result')) {
        const t = alertText();
        block(t);
        return { id, result: /이용 확인|이상 이용|제한/.test(t) ? 'risk' : 'blocked' };
      }
      await waitFor(() => /표가 확정|확인하고 있어요/.test(document.body.textContent), 30000, '결제 결과');
      log(`✅ ${id}번 운행 ${need}석 결제`);
      return { id, result: 'paid', seats: need };
    };

    // 1. 고른 열차를 한 번에 많이 → 한도에 막히고 줄여서 결제
    const first = await buyOnce(o.runId, o.people, '1회차');
    // 2. 같은 열차를 또 → 열차당·명절 한도
    await sleep(800);
    const second = await buyOnce(first.id, 2, '2회차');
    // 3. 다른 날 열차를 2석씩 빠르게 계속 → 위험 점수에 잡힐 때까지 (배치 1분마다).
    //    같은 열차를 한도(열차당)까지 사고, 한도에 막히거나 살 열차가 없으면 다음 날로
    const skip = [String(first.id)];
    let final = second.result === 'risk' ? second : null;
    let date = o.date2 || o.date;
    for (let round = 3, misses = 0; !final && round <= (o.rounds || 12) && misses < 4; round++) {
      await sleep(o.speed === 'show' ? 3000 : 1500);
      const r = await buyOnce(null, 2, `${round}회차`, skip, date);
      if (r.result === 'risk') final = r;
      else if (r.id && (r.result === 'limit' || r.result === 'blocked')) skip.push(String(r.id));
      if (r.result === 'none') {
        misses += 1;
        date = nextDay(date);
        round -= 1; // 날짜만 바꿈
      } else misses = 0;
      if (!final && r.result === 'paid' && round === 4) log('위험 점수 계산을 기다리며 계속 삽니다 (배치 1분마다)');
    }
    if (final) {
      patch(() => ({ status: 'blocked', final: `방어에 막혔어요: ${alertText() || '이상 이용 감지'}` }));
    } else {
      patch(() => ({ status: 'done', final: '정해진 횟수를 다 돌았어요 (위험 점수 차단은 아직 안 걸림 — 배치가 1분마다라 조금 더 돌려 보세요)' }));
    }
    log('아래 [녹화 다시 보기]로 관리자 화면 케이스(A-06)에서 이 커서의 움직임을 재생할 수 있어요 (관리자 로그인)');
  } catch (e) {
    if (e instanceof Stopped) patch(() => ({ status: 'stopped', step: '멈춤' }));
    else {
      patch(() => ({ status: 'error', final: `오류: ${e.message}` }));
      log(`오류: ${e.message}`);
    }
  }
}
