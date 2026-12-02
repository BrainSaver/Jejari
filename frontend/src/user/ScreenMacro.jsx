import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { get as apiGet, logout, post as apiPost, restoreDevice, subscribeRequestLog, switchToFreshDevice, tokenClaims } from '../api/client.js';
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
 * 같이 예매할 일반 사람(기본 10명, 실행기가 있을 때): 시작 전에 실행기(POST /api/macro/humans)가 사람 무리를 처음 고른 열차에 띄우고,
 * 이 패널이 실행기 상태를 물어 "매크로 N석 / 일반 사람 몇 명 중 몇 명이 표"를 나란히 보여 준다. 사람이 산 표는 돌려주지 않는다.
 *
 * 커서는 직선·일정 속도로 움직이고 진짜 mousemove·click 이벤트를 보낸다 → 화면 녹화(recorder)에 기계적인 움직임으로 남는다.
 * 캡챠가 켜져 있으면 결제 직전에 막히므로 시연 때는 운영 설정 payment.captcha_enabled = N.
 */
export const SCREEN_MACRO_EVENT = 'jejari:screen-macro';
/** 화면 매크로 계정 공통 비밀번호 (src/main/java/com/jejari/risk/admin/TestAccounts.java와 같게) */
export const MACRO_PASSWORD = 'macro1234!';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nextDay = (iso) => {
  const d = new Date(`${iso}T12:00:00+09:00`);
  d.setDate(d.getDate() + 1);
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Seoul' });
};
class Stopped extends Error {}

/**
 * 지금 돌고 있는 엔진 (원래 계정·기기로 돌아가기까지 포함). 막힌 뒤 돌아가기 전 몇 초 동안 패널은 이미 [닫기]라 다시 시작할 수 있었는데,
 * 그러면 새 실행이 앞 실행의 매크로 계정·기기를 "원래"로 적고, 앞 실행이 뒤늦게 로그아웃·기기 복원을 해 새 실행이 원래 기기로 봇 짓을 했다
 * (12-02 팀 시연: 다시 실행이 안 되고, 끝나도 원래 계정으로 안 돌아오고, 그 브라우저의 다른 계정까지 막힘) → 앞 엔진이 끝날 때까지 기다렸다 시작
 */
let engineBusy = null;
let engineSeq = 0; // 실행마다 번호. 패널 상태에 붙여 앞 엔진의 늦은 로그가 다른 패널에 섞이지 않게
/** 매크로를 처음 누른 사람의 원래 계정 (매크로 계정·로그아웃 상태에서 다시 시작해도 끝나면 이 계정으로 돌아가게) */
let originalEmail = null;
const isMacroAccount = (email) => /^(macro|screen)[a-z0-9]+@loadtest\.example\.com$/.test(email || '');

export default function ScreenMacro() {
  const navigate = useNavigate();
  const [run, setRun] = useState(null); // {status: running|blocked|done|stopped|error, step, lines[], blocks[], final}
  const ctl = useRef({ stop: false });

  useEffect(() => {
    const onStart = (e) => {
      if (run?.status === 'running') return;
      const o = e.detail;
      const begin = () => {
        ctl.current = { stop: false };
        const id = ++engineSeq;
        const state = { id, status: 'running', step: '준비', lines: o.note ? [o.note] : [], blocks: [], final: null, opts: o, seats: 0,
          humans: o.humans ? { want: o.humans, done: false } : null };
        setRun(state);
        // 패널을 닫았거나 다음 실행 패널로 바뀐 뒤에는 이 엔진의 로그를 반영하지 않는다
        // (12-02: [닫기] 뒤 돌아가는 중인 앞 엔진이 빈 패널에 로그를 써 "r.lines is not iterable"로 화면이 깨졌다)
        const p = engine(o, navigate, ctl.current, (patch) => setRun((r) => (r && r.id === id ? { ...r, ...patch(r) } : r)));
        engineBusy = p.finally(() => {
          if (engineBusy === p) engineBusy = null;
        });
      };
      if (engineBusy) {
        // 앞 실행이 아직 원래 계정·기기로 돌아가는 중 → 끝나면 바로 시작. 패널을 닫았어도 대기 패널을 띄우고 앞 엔진의 돌아가기 로그를 이어서 보여 줌
        const wait = '앞 실행이 원래 기기·계정으로 돌아가는 중이에요. 끝나면 바로 다시 시작해요';
        setRun((r) => (r
          ? { ...r, status: 'running', step: '다음 실행 대기', lines: [...r.lines, wait] }
          : { id: engineSeq, status: 'running', step: '다음 실행 대기', lines: [wait], blocks: [], final: null, opts: o, seats: 0, humans: null }));
        const prev = engineBusy;
        prev.then(begin);
        return;
      }
      begin();
    };
    window.addEventListener(SCREEN_MACRO_EVENT, onStart);
    return () => window.removeEventListener(SCREEN_MACRO_EVENT, onStart);
  }, [run?.status, navigate]);

  // 같이 예매하는 일반 사람: 실행기 상태를 3초마다 물어 끝나면 결과(표를 받은 사람·좌석)를 패널에 (GET은 로그인 없이 됨)
  const humansWatching = !!run?.humans && !run.humans.done;
  const runnerBase = run?.opts?.runner ?? '';
  useEffect(() => {
    if (!humansWatching) return undefined;
    let alive = true;
    const until = Date.now() + 35 * 60_000; // 실행기는 30분에 멈춤
    const tick = async () => {
      try {
        const s = await fetch(runnerBase + '/api/macro').then((r) => r.json());
        const c = s?.current;
        if (!alive || c?.bot !== 'humans') return;
        const h = c.compare?.humans;
        if (!s.running) setRun((r) => r && ({ ...r, humans: { ...r.humans, done: true, stopped: c.stopped, people: h?.people, got: h?.got, seats: h?.seats } }));
      } catch { /* 실행기가 잠깐 안 받으면 다음 차례 */ }
      if (alive && Date.now() > until) setRun((r) => r && ({ ...r, humans: { ...r.humans, done: true } }));
    };
    const t = setInterval(tick, 3000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [humansWatching, runnerBase]);

  if (!run) return null;
  const done = run.status !== 'running';
  const hu = run.humans;
  const stopAll = () => {
    ctl.current.stop = true;
    if (hu && !hu.done) {
      // 사람 무리도 같이 멈춤 (공용 서버는 매크로 창에서 로그인한 관리자 토큰으로)
      const t = run.opts.runnerToken;
      fetch(runnerBase + '/api/macro/stop', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: `Bearer ${t}` } : {}) }, body: '{}' })
        .catch(() => {});
    }
  };
  // [닫기]: 패널을 닫으면 아직 사는 중인 일반 사람 무리도 멈춘다 (안 멈추면 실행기가 다음 시작을 "이미 돌고 있음"으로 거절했다)
  const close = () => {
    if (hu && !hu.done) stopAll();
    removeCursor();
    setRun(null);
  };
  return (
    <div className={'sm-panel ' + run.status} role="status" aria-live="polite">
      <div className="sm-head">
        <b>🤖 화면 매크로</b>
        <span className="sm-step">{run.status === 'running' ? run.step : run.status === 'blocked' ? '막혔어요' : run.status === 'stopped' ? '멈춤' : run.status === 'error' ? '오류' : '끝'}</span>
        {done
          ? <button type="button" onClick={close}>닫기</button>
          : <button type="button" onClick={stopAll}>멈추기</button>}
      </div>
      {run.final && <div className="sm-final">🛑 {run.final}</div>}
      {hu && (
        <div className="sm-vs">
          <span>🤖 매크로 <b>{run.seats}석</b></span>
          {hu.done
            ? (hu.got != null
              ? <span>👥 일반 사람 {hu.people}명 중 <b>{hu.got}명</b>이 표 · <b>{hu.seats}석</b>{hu.stopped ? ' (멈춤)' : ''}</span>
              : <span>👥 일반 사람 결과를 못 받았어요{hu.stopped ? ' (멈춤)' : ''}</span>)
            : <span>👥 일반 사람 {hu.want}명이 같은 열차를 예매하는 중…</span>}
        </div>
      )}
      {done && run.memberId && (
        <a className="sm-replay" href={`/admin/cases?member=${encodeURIComponent(run.memberId)}`} target="_blank" rel="noopener">
          ▶ 관리자 화면에서 이 매크로의 녹화 다시 보기
        </a>
      )}
      {run.restored && (
        <div className="sm-back">↩ {typeof run.restored === 'string' || run.restored === 'out' ? '매크로 계정에서 나와 ' : ''}원래 기기로 돌아왔어요{typeof run.restored === 'string' && run.restored !== 'out' ? <> · <b>{run.restored}</b>로 다시 로그인하세요</> : ''}</div>
      )}
      {run.blocks.length > 0 && (
        <>
          <div className="sm-sum">
            {Object.entries(BLOCK_KIND).map(([k, [icon, label]]) => {
              const n = run.blocks.filter((b) => b.kind === k).length;
              return n > 0 && <span key={k} className={'sm-tag ' + k}>{icon} {label} {n}</span>;
            })}
          </div>
          <ul className="sm-blocks">
            {run.blocks.map((b, i) => (
              <li key={i} className={b.kind}><b>{BLOCK_KIND[b.kind][0]} {BLOCK_KIND[b.kind][1]}</b> · {b.text}</li>
            ))}
          </ul>
        </>
      )}
      <ol className="sm-log">{run.lines.slice(-7).map((l, i) => <li key={i}>{l}</li>)}</ol>
    </div>
  );
}

/**
 * 막힌 이유 나누기: 우리 방어가 매크로를 막은 것(위험 점수·단계 속도·매수 한도)과, 좌석이 다른 사람에게 실제로 넘어가 못 산 것(선점 경쟁·매진).
 * 시연에서 "방어가 막았다"와 "그냥 표가 없었다"를 섞어 보이지 않게. 화면에 뜬 안내 문구로 가른다 (Seats.jsx·Pay.jsx 문구)
 */
const BLOCK_KIND = {
  defense: ['🛡', '매크로 방어에 막힘'],
  taken: ['👥', '다른 사람이 먼저 가져감'],
  other: ['⚠', '그 밖의 이유'],
};
export function blockKind(text) {
  const t = text || '';
  if (/다른 분|다른 사람|이미 선택된 좌석|먼저 (잡|선택)|매진|빈 좌석이 모자|빈 좌석이 \d+석 없|남은 좌석이 없/.test(t)) return 'taken';
  if (/이상 이용|이용 확인|확인이 필요|제한|매수|한도|다 썼어요|명까지 예매|자동 입력 방지|캡챠|사람인지 한 번 확인|확인을 여러 번|여러 사람이 이미 쓰고/.test(t)) return 'defense';
  return 'other';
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
  const block = (text, kind = blockKind(text)) => {
    patch((r) => ({ blocks: [...r.blocks, { text, kind }] }));
    log(`⛔ ${BLOCK_KIND[kind][1]}: ${text}`);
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
    // 숨은 요소(폰용·PC용 중 안 보이는 쪽)를 누르면 위치가 (0,0)이라 커서가 왼쪽 위로 간다 → 같은 녹화 ID의 보이는 쪽으로
    if (!shown(el) && el.dataset?.rec) el = $$(`[data-rec="${el.dataset.rec}"]`).find(shown) || el;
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
  /** 화면에 실제로 보이는가 (display:none 안쪽이면 크기가 0). 좌석 화면은 폰용·PC용 좌석표를 둘 다 그리고 하나를 숨긴다 */
  const shown = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const button = (re, root = document) => $$('button', root).filter(shown).find((b) => re.test(b.textContent.trim()));
  /** 좌석 화면의 한도 안내에서 어디서 걸렸는지 (Seats.jsx LIMIT_WHERE와 같은 말) */
  const limitScope = () => {
    const m = document.body.textContent.match(/(한 번에|이 열차에서|오늘|이번 명절에) (\d+명까지 예매할 수 있어요|살 수 있는 매수를 다 썼어요)/);
    return m ? { '한 번에': 'PER_RESERVATION', '이 열차에서': 'PER_RUN', '오늘': 'PER_DAY', '이번 명절에': 'PER_HOLIDAY' }[m[1]] : null;
  };
  const SCOPE_KO = { PER_RESERVATION: '1회', PER_RUN: '열차당', PER_DAY: '하루', PER_HOLIDAY: '명절 전체' };
  const path = () => window.location.pathname;
  const alertText = () => $$('[role=alert]').map((a) => a.textContent.trim()).filter(Boolean).pop();

  const paidIds = []; // 이 실행이 결제한 예약 번호 (끝나면 돌려줄 표)
  const back = { email: null, device: null, switched: false }; // 끝나면 돌아갈 원래 계정·기기
  try {
    cursor();
    place(pos.x, pos.y);

    // 0. 새 기기(기본) + 새 시험 계정 + 화면으로 로그인.
    //    기기를 그대로 두면 실행마다 새 계정·새 명의·새 카드여도 같은 기기의 위험 점수(연결 계정 수, 반감기 30일의 이전 점수)가
    //    이어져 새 계정이 처음부터 높은 점수로 시작한다 (회원 점수 = 명의·카드·기기 점수 중 최댓값). 새로고침하면 원래 기기로
    // 끝나면(막힘·끝·멈춤·오류 모두) 원래 기기·원래 계정으로 돌아가려고 미리 적어 둔다 (backToOriginal)
    const before = tokenClaims();
    const nowEmail = before?.role === 'MEMBER' ? await apiGet('/api/v1/me').then((me) => me?.email || null).catch(() => null) : null;
    if (nowEmail && !isMacroAccount(nowEmail)) originalEmail = nowEmail;
    back.email = originalEmail; // 매크로 계정이 남아 있거나 로그아웃 상태에서 다시 시작해도 처음 원래 계정으로 돌아감
    if (o.device !== 'same') {
      switchToFreshDevice();
      back.device = true;
      log('새 기기 ID로 시작 (이 브라우저의 기기 점수와 따로 셈, 새로고침하면 원래 기기)');
    } else {
      log('이 브라우저 기기 그대로 — 실행마다 같은 기기에 계정이 쌓여 기기 점수가 올라감');
    }
    step('새 시험 계정 만드는 중');
    const tag = Date.now().toString(36).slice(-6);
    // 비밀번호는 모든 매크로 계정이 같다 (관리자 화면·발표에서 바로 로그인해 보려고, 12-02). 가짜 도메인 시험 계정이라 공개해도 됨.
    // 가입 규칙(10자 이상·4종 이상·흔한 패턴 아님·이메일 아이디 미포함)은 통과. 바꾸면 TestAccounts.java도 같이
    const email = `macro${tag}@loadtest.example.com`;
    const password = MACRO_PASSWORD;
    const phone = `010${String(Math.floor(10000000 + Math.random() * 89999999))}`.replace(/0000$/, '1234');
    const post = async (url, body) => {
      const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (r.status === 429) {
        // 가입 시도 한도: IP당 시간당 10번이고 계정 하나에 본인인증 + 가입 2번을 써서, 한 PC에서 한 시간에 5번 돌리면 걸린다
        throw new Error('새 계정 만들기가 IP 시도 한도에 걸렸어요 (IP당 시간당 10번, 실행 한 번에 2번). '
          + '관리자 화면 → 운영 설정 → "인증 제한 임시 해제"에서 이 PC를 풀고 다시 시작하세요');
      }
      if (!r.ok) throw new Error(`${j.message || r.status} (${url.split('/').pop()})`);
      return j;
    };
    const v = await post('/api/v1/auth/verify', { name: '화면매크로', phone, provider: 'MOCK_PASS' });
    await post('/api/v1/auth/signup', { verificationToken: v.verificationToken, email, password });
    log(`계정 ${email} / 비밀번호 ${password}`);
    back.switched = true;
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
        const scope = limitScope() || 'PER_RUN';
        await moveTo(hb.getBoundingClientRect().left + 40, hb.getBoundingClientRect().top + 20);
        block(`${hb.textContent.trim()} — ${SCOPE_KO[scope]} 매수 한도`, 'defense');
        return { id, result: 'limit', scope };
      }
      if (/명까지 예매할 수 있어요/.test(hb.textContent)) {
        const scope = limitScope() || 'PER_RESERVATION';
        await moveTo(hb.getBoundingClientRect().left + 40, hb.getBoundingClientRect().top + 20);
        block(`${people}명은 안 됨: "${hb.textContent.trim()}" — ${SCOPE_KO[scope]} 매수 한도`, 'defense');
        const minus = $$('button[aria-label$="한 명 빼기"]').filter(shown)[0];
        for (let i = 0; i < 9 && /명까지 예매할 수 있어요/.test(holdBtn()?.textContent || ''); i++) await click(minus, i ? null : '인원 줄이기');
      }
      const need = Number((holdBtn().textContent.match(/(\d+)석 더/) || [])[1] || 0);
      const freeSeats = () => $$('button.seat.free').filter(shown).slice(0, need);
      let free = freeSeats();
      if (free.length < need) {
        // 지금 호차에 빈 좌석이 모자라면 빈 좌석이 넉넉한 다른 호차로 (일반실 먼저). 사람처럼 호차를 옮기는 것이지 방어에 막힌 게 아니다.
        // 전에는 여기서 "막힘"으로 끝내 1호차가 찬 열차(같이 예매하는 일반 사람이 있으면 더 자주)에서 첫 회차가 늘 실패했다 (12-01)
        const pick = $$('[role=tablist][aria-label="호차"] [role=tab]').filter(shown)
          .filter((t) => t.getAttribute('aria-selected') !== 'true')
          .map((t) => ({ t, n: Number([...t.querySelectorAll('span')].pop()?.textContent || 0), first: /특실/.test(t.textContent) }))
          .filter((x) => x.n >= need)
          .sort((a, b) => a.first - b.first || b.n - a.n)[0];
        if (pick) {
          await click(pick.t, `${pick.t.textContent.match(/\d+호차/)?.[0] || '다른 호차'}로 옮김`);
          try {
            await waitFor(() => freeSeats().length >= need && freeSeats(), 5000, '다른 호차 좌석');
          } catch (e) {
            if (e instanceof Stopped) throw e; // 시간이 지난 것만 아래에서 모자람으로 처리
          }
          free = freeSeats();
        }
      }
      if (free.length < need) {
        block('이 호차에 빈 좌석이 모자라요', 'taken');
        return { id, result: 'blocked' };
      }
      for (const s of free) await click(s, null);
      log(`좌석 ${need}석 고름`);
      hb = holdBtn();
      await click(hb, '이 좌석 잡기');
      await waitFor(() => path().startsWith('/pay/') || (path().includes('/seats') && alertText()), 20000, '좌석 잡기');
      if (!path().startsWith('/pay/')) {
        const t = alertText();
        block(t);
        // 선점 단계 차단(SEAT_RISK_BLOCKED: 위험 점수·사람 손으로 불가능한 단계 속도)이면 매크로를 끝냄
        return { id, result: /이상 이용|제한/.test(t || '') ? 'risk' : 'blocked' };
      }
      // 결제
      step(`${label}: 결제`);
      const pay = await waitFor(() => button(/결제하기$/), 15000, '결제 화면');
      // 결제 요청의 오류 코드 (결제 위험 차단은 안내가 뜨자마자 결과 화면으로 넘어가 화면 글자로는 놓친다)
      const since = new Date();
      let payCode = null;
      const off = subscribeRequestLog((l) => {
        const e = l.find((x) => x.at >= since && x.method === 'POST' && x.code);
        if (e) payCode = e.code;
      });
      await click(pay, '결제하기');
      // 결제 위험 차단(PAYMENT_RISK_BLOCKED)은 안내를 띄우자마자 결과 화면(승인 안 됨)으로 넘어가 버려 안내를 놓친다 → 본 안내를 기억
      let seen = '';
      try {
        await waitFor(() => {
          const a = alertText();
          if (a) seen = a;
          return path().endsWith('/result') || a;
        }, 30000, '결제');
      } finally {
        setTimeout(off, 1500); // 결과 화면으로 넘어간 뒤 늦게 닿는 기록까지
      }
      if (!path().endsWith('/result')) {
        const t = alertText();
        block(t);
        return { id, result: /이용 확인|이상 이용|제한/.test(t) ? 'risk' : 'blocked' };
      }
      // 결과 화면: 확정 · 확인 중 · 승인 안 됨(좌석이 다른 분께 돌아감). 승인 안 됨을 기다리지 않으면 30초 뒤 오류로 끝났다
      await waitFor(() => /표가 확정|확인하고 있어요|승인되지 않았어요/.test(document.body.textContent), 30000, '결제 결과');
      if (/승인되지 않았어요/.test(document.body.textContent)) {
        await sleep(300);
        if (payCode === 'PAYMENT_RISK_BLOCKED' || /이상 이용|제한/.test(seen)) {
          block('이상 이용이 감지되어 결제가 제한되었어요 (PAYMENT_RISK_BLOCKED, 잡아 둔 좌석은 풀림)', 'defense');
          return { id, result: 'risk' };
        }
        block(`결제가 승인되지 않았어요${seen ? ` — ${seen}` : ''}`);
        return { id, result: 'blocked' };
      }
      paidIds.push(path().split('/')[2]); // /pay/{예약 번호}/result
      patch((r) => ({ seats: (r.seats || 0) + need }));
      log(`✅ ${id}번 운행 ${need}석 결제`);
      return { id, result: 'paid', seats: need };
    };

    // 매크로를 끝내는 막힘: 위험 점수 차단, 또는 하루·명절 전체 한도 (그 뒤로는 어느 열차도 못 삼)
    const isFinal = (r) => r.result === 'risk' || (r.result === 'limit' && (r.scope === 'PER_DAY' || r.scope === 'PER_HOLIDAY'));
    let round = 1;
    // 1. 고른 열차를 한 번에 많이 → 1회 한도에 막히면 줄여서 결제
    const first = await buyOnce(o.runId, o.people, `${round++}회차`);
    let final = isFinal(first) ? first : null;
    // 2. 같은 열차를 한도까지 계속 → "이 열차에서 … 다 썼어요" (열차당 한도. 평시 10매·명절 4매)
    for (let i = 0; !final && first.id && i < 6; i++) {
      await sleep(o.speed === 'show' ? 1500 : 600);
      const r = await buyOnce(first.id, 2, `${round++}회차`);
      if (isFinal(r)) final = r;
      if (r.result !== 'paid') break; // 열차당 한도에 막힘 → 다른 열차로
    }
    // 3. 다른 열차를 2석씩 빠르게 계속 → 하루 한도(20매)나 위험 점수 차단(배치 1분마다)까지.
    //    한도에 막힌 열차는 건너뛰고, 그날 살 열차가 없으면 다음 날로
    const skip = first.id ? [String(first.id)] : [];
    let date = o.date2 || o.date;
    for (let misses = 0; !final && round <= (o.rounds || 30) && misses < 4; round++) {
      await sleep(o.speed === 'show' ? 3000 : 1200);
      const r = await buyOnce(null, 2, `${round}회차`, skip, date);
      if (isFinal(r)) final = r;
      else if (r.id && (r.result === 'limit' || r.result === 'blocked')) skip.push(String(r.id));
      if (r.result === 'none') {
        misses += 1;
        date = nextDay(date);
        round -= 1; // 날짜만 바꿈
      } else misses = 0;
      if (!final && r.result === 'paid' && round === 4) log('위험 점수 계산을 기다리며 계속 삽니다 (배치 1분마다, 하루 20매에서도 막힘)');
    }
    if (final?.result === 'risk') {
      patch(() => ({ status: 'blocked', final: `위험 점수 차단에 막혔어요: ${alertText() || '이상 이용 감지'}` }));
    } else if (final) {
      patch(() => ({ status: 'blocked', final: `${SCOPE_KO[final.scope]} 매수 한도에 막혀 더 살 수 없어요 (본인인증 기준이라 계정을 바꿔도 같은 사람이면 막힘)` }));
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
  await refund(o, paidIds, log);
  await backToOriginal(back, navigate, ctl, patch, log, o);
}

/**
 * 끝나면 매크로 계정에서 원래대로 (12-02 대표 요청): 매크로 계정이 로그인된 채 남거나 매크로용 새 기기 ID를 계속 쓰면,
 * 그 탭에서 원래 계정으로 다시 로그인했을 때 막힌 매크로 기기의 위험 점수가 원래 계정에 붙어 같이 막힌다.
 * 막힌 장면을 잠깐 보여 준 뒤 매크로 계정 로그아웃(서버 세션 폐기) → 원래 기기 ID로 → 원래 계정 로그인 화면(이메일 채움).
 * 리프레시 쿠키는 브라우저가 감춰 두는 값이라(httpOnly) 원래 로그인 상태를 그대로 되살릴 수는 없어 비밀번호만 다시 넣는다
 */
async function backToOriginal(back, navigate, ctl, patch, log, o) {
  if (!back.switched && !back.device) return;
  const wait = ctl.stop ? 0 : (o.speed === 'show' ? 8000 : 6000);
  if (wait) {
    log(`${wait / 1000}초 뒤 매크로 계정에서 나가 원래 기기·계정으로 돌아가요 (그동안 다시 실행을 누르면 돌아간 뒤 시작)`);
    await sleep(wait);
  }
  restoreDevice(); // 브라우저에 저장된 원래 기기
  removeCursor();
  if (!back.switched) {
    // 매크로 계정으로 바꾸기 전에 멈춤·오류 → 원래 계정은 로그인된 그대로
    patch(() => ({ restored: true }));
    log('원래 기기로 돌아왔어요 (원래 계정은 그대로)');
    return;
  }
  // 로그인해야 보이는 화면(결제 등)에서 로그아웃하면 그 화면이 먼저 로그인 화면(next=그 화면)으로 보내 버린다 → 검색 화면으로 옮긴 뒤 로그아웃
  navigate('/');
  await sleep(300);
  await logout().catch(() => {});
  await sleep(200);
  patch(() => ({ restored: back.email || 'out' }));
  log(back.email ? `원래 기기로 돌아왔어요. 원래 계정(${back.email})으로 다시 로그인하세요` : '매크로 계정에서 로그아웃하고 원래 기기로 돌아왔어요');
  navigate(back.email ? `/login?email=${encodeURIComponent(back.email)}&next=${encodeURIComponent('/')}` : '/');
}

/**
 * 산 표 돌려주기 (기본 켬): 리허설마다 공용 서버의 실제 열차 좌석이 최대 20석씩 줄지 않게, 같은 계정으로 사용자 취소를 한다.
 * 계정·케이스·화면 녹화·행동 로그는 그대로라 관리자 화면(A-06)에서 녹화를 계속 볼 수 있다. 환불·대기자 제안도 실제 흐름 그대로 탄다.
 * 결제 직후 취소라 "구매 후 30분 안 취소"(CANCEL_AFTER_PAY) 신호도 남는다
 */
async function refund(o, paidIds, log) {
  if (o.refund === false || paidIds.length === 0) {
    if (paidIds.length) log(`산 표 ${paidIds.length}건은 그대로 둠 (예매 내역에서 볼 수 있어요)`);
    return;
  }
  let ok = 0;
  for (const id of paidIds) {
    try {
      await apiPost(`/api/v1/reservations/${id}/cancel`);
      ok += 1;
    } catch (e) {
      log(`예약 ${id} 취소 못 함: ${e.message || e}`);
    }
  }
  log(`↩ 산 표 ${ok}/${paidIds.length}건 취소 — 좌석을 돌려줬어요 (계정·케이스·녹화는 그대로)`);
}
