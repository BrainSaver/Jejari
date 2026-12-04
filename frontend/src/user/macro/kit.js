import { get as apiGet, logout, memberLogin, post as apiPost, restoreDevice, subscribeRequestLog, switchToFreshDevice, tokenClaims } from '../../api/client.js';
import { clearPass, loadPass, savePass } from '../../lib/pass.js';
import { seoulToday } from '../../lib/time.js';
import { LOCK_SVG } from './MacroIcon.jsx';

/**
 * 화면 매크로 도구 (12-02 리메이크). 시나리오(scenarios.js)가 이 도구로 "막히는 방식 하나"씩을 보여 준다.
 *
 * - 커서: 빨간 MACRO 커서가 진짜 mousemove·click 이벤트를 보낸다 → 화면 녹화(recorder)에 그대로 남아 서버의 마우스 규칙이 본다
 * - 마우스 모양: linear(직선·일정 속도, LINEAR_MOUSE가 잡음) · human(곡선·가감속·떨림, 사람처럼) · teleport(순간이동)
 * - 단계 속도: fast(좌석표→선점, 선점→결제를 1초 안에, INHUMAN_STEP) · human(보고 고르는 시간을 둠)
 * - 계정: 시나리오마다 새 시험 계정(@loadtest.example.com, 비밀번호 공통) + 보통 새 기기 → 점수가 시나리오끼리 섞이지 않게
 */
export const MACRO_PASSWORD = 'macro1234!';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export class Stopped extends Error {}
const nextDay = (iso) => {
  const d = new Date(`${iso}T12:00:00+09:00`);
  d.setDate(d.getDate() + 1);
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Seoul' });
};
const rand = (a, b) => a + Math.random() * (b - a);
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);

/**
 * 막힌 이유 나누기: 우리 방어가 막은 것과, 좌석이 다른 사람에게 넘어가 못 산 것을 섞어 보이지 않게 (Seats.jsx·Pay.jsx 문구)
 */
export const BLOCK_KIND = {
  defense: ['shield', '매크로 방어에 막힘'],
  taken: ['taken', '다른 사람이 먼저 가져감'],
  other: ['alert', '그 밖의 이유'],
};
export function blockKind(text) {
  const t = text || '';
  if (/다른 분|다른 사람|이미 선택된 좌석|먼저 (잡|선택)|매진|빈 좌석이 모자|빈 좌석이 \d+석 없|남은 좌석이 없/.test(t)) return 'taken';
  if (/이상 이용|이용 확인|확인이 필요|제한|매수|한도|다 썼어요|명까지 예매|자동 입력 방지|캡챠|사람인지 한 번 확인|확인을 여러 번|여러 (사람|명의)|입장 토큰|너무 자주|시도가 너무|요청이 너무/.test(t)) return 'defense';
  return 'other';
}

// ------------------------------------------------------------ 커서

const CURSOR_ID = '__screen_macro_cursor';
let pos = { x: 40, y: 40 };
export function cursor() {
  let c = document.getElementById(CURSOR_ID);
  if (!c) {
    c = document.createElement('div');
    c.id = CURSOR_ID;
    c.innerHTML = '<span>MACRO</span>';
    document.body.appendChild(c);
    place(pos.x, pos.y);
  }
  return c;
}
export function removeCursor() {
  document.getElementById(CURSOR_ID)?.remove();
  document.getElementById(MARK_ID)?.remove();
}

/**
 * 누르는 자리에 빨간 네모 + 설명 (k6 시연 영상처럼). 화면 전체를 어둡게 하지 않는다 (12-02: 깜빡임처럼 보였음)
 */
const MARK_ID = '__screen_macro_mark';
let markTimer = null;
export function hideMark() {
  document.getElementById(MARK_ID)?.classList.remove('show');
}
export function markEl(el, label, holdMs = 2200) {
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height) return;
  let m = document.getElementById(MARK_ID);
  if (!m) {
    m = document.createElement('div');
    m.id = MARK_ID;
    m.innerHTML = '<span></span>';
    document.body.appendChild(m);
  }
  const pad = 6;
  m.style.left = `${r.left - pad}px`;
  m.style.top = `${r.top - pad}px`;
  m.style.width = `${r.width + pad * 2}px`;
  m.style.height = `${r.height + pad * 2}px`;
  m.querySelector('span').textContent = label;
  m.classList.toggle('below', r.top < 60);
  m.classList.remove('show');
  void m.offsetWidth; // 다시 나타나는 모션
  m.classList.add('show');
  clearTimeout(markTimer);
  markTimer = setTimeout(() => m.classList.remove('show'), holdMs);
}
export function cursorLabel(text) {
  const s = cursor().querySelector('span');
  if (s) s.textContent = text;
}
function place(x, y) {
  const c = document.getElementById(CURSOR_ID);
  if (c) c.style.transform = `translate(${x}px, ${y}px)`;
}
/** 막힌 자리: 커서가 X로 바뀌고 그 자리에 빨간 물결 (모션은 CSS, 움직임 줄이기면 없음) */
export function cursorBlocked() {
  const c = cursor();
  c.classList.add('blocked');
  const ring = document.createElement('div');
  ring.className = 'sm-ripple';
  ring.style.left = `${pos.x}px`;
  ring.style.top = `${pos.y}px`;
  document.body.appendChild(ring);
  setTimeout(() => ring.remove(), 1600);
  setTimeout(() => c.classList.remove('blocked'), 2600);
}

// ------------------------------------------------------------ 도구

/**
 * @param o     시작 옵션 (from, to, date, date2, runId, people, refund, …)
 * @param ctl   {stop} — 멈추기
 * @param ui    {log, step, block, patch} — 패널에 쓰기 (ScreenMacro가 넘김)
 */
export function makeKit(o, ctl, ui, navigate) {
  const style = { mouse: 'human', steps: 'human' };
  const check = () => {
    if (ctl.stop) throw new Stopped();
  };
  const wait = async (ms) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      check();
      await sleep(Math.min(200, until - Date.now()));
    }
  };

  /** 마우스 이동. 진짜 mousemove를 보낸다 (화면 녹화에 남음) */
  const emit = (x, y) => {
    place(x, y);
    (document.elementFromPoint(x, y) || document.body).dispatchEvent(
      new MouseEvent('mousemove', { bubbles: true, clientX: x, clientY: y, view: window }));
  };
  const moveTo = async (x, y) => {
    check();
    const from = { ...pos };
    if (style.mouse === 'teleport') {
      emit(x, y);
      pos = { x, y };
      await sleep(30);
      return;
    }
    const dx = x - from.x;
    const dy = y - from.y;
    const dist = Math.hypot(dx, dy);
    if (style.mouse === 'linear' || style.mouse === 'linear-fast') {
      // 직선·일정 속도: 사람 손은 이렇게 못 움직인다 (LINEAR_MOUSE)
      const speed = style.mouse === 'linear-fast' ? 2.6 : 0.8; // px/ms
      const ms = Math.max(40, dist / speed);
      const steps = Math.max(4, Math.round(ms / 16));
      for (let i = 1; i <= steps; i++) {
        check();
        emit(from.x + (dx * i) / steps, from.y + (dy * i) / steps);
        await sleep(ms / steps);
      }
      pos = { x, y };
      return;
    }
    // 사람처럼: 휘는 곡선(3차 베지어) + 천천히 출발해 빨라졌다 느려짐 + 손떨림, 끝에서 살짝 지나쳤다 돌아옴.
    // 12-03: 위험 사용자 촘촘한 녹화(0.05초 간격)에서는 짧은 구간이 곧고 속도가 고르게 보여 예매 한 번에 "기계 직선"이 11번 잡혔다
    // (서버 MouseMotion: 점 5개가 현/호 ≥ 0.98, 속도 변동 ≤ 15%). 모의 계산(scratchpad mousesim)으로 맞춘 값:
    // 속도를 0.03~0.08초 덩어리마다 0.15~2.8배로 바꾸고, 진행 방향에 수직인 손떨림 8~14px → 예매 한 번에 0.6번
    const bend = Math.max(40, Math.min(180, dist * 0.35)) * (Math.random() < 0.5 ? -1 : 1);
    const nx = dist ? -dy / dist : 0;
    const ny = dist ? dx / dist : 0;
    const c1 = { x: from.x + dx * rand(0.2, 0.4) + nx * bend * rand(0.5, 1), y: from.y + dy * rand(0.2, 0.4) + ny * bend * rand(0.5, 1) };
    const c2 = { x: from.x + dx * rand(0.6, 0.85) + nx * bend * rand(0.1, 0.5), y: from.y + dy * rand(0.6, 0.85) + ny * bend * rand(0.1, 0.5) };
    // 12-03 "마우스가 너무 느리다" → 두 배 빠르게. 모의 계산에서 촘촘한 녹화 기준 예매 한 번에 기계 직선 0.75번(문턱 8)이라 보안을 끄지 않아도 됨
    const ms = Math.max(160, 140 + dist * rand(0.35, 0.6));
    const steps = Math.max(10, Math.round(ms / 16));
    const over = { x: x + rand(-6, 6), y: y + rand(-5, 5) };
    const amp = rand(8, 14);
    const per = rand(70, 130);
    let speed = 1;
    let chunkLeft = 0;
    let t0 = 0;
    for (let i = 1; i <= steps; i++) {
      check();
      if (chunkLeft <= 0) {
        speed = rand(0.15, 2.8);
        chunkLeft = rand(30, 80);
      }
      const lin = i / steps;
      const t = lin < 0.5 ? 2 * lin * lin : 1 - (-2 * lin + 2) ** 2 / 2; // 가감속
      const u = 1 - t;
      const bx = u * u * u * from.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * over.x;
      const by = u * u * u * from.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * over.y;
      const dt = (ms / steps) * speed;
      t0 += dt;
      chunkLeft -= dt;
      const w = amp * Math.sin((t0 / per) * 2 * Math.PI) * (1 - Math.abs(2 * lin - 1)); // 출발·도착에서는 떨림 0
      emit(bx + nx * w + rand(-1, 1), by + ny * w + rand(-1, 1));
      await sleep(dt);
    }
    for (let i = 1; i <= 4; i++) {
      emit(over.x + ((x - over.x) * i) / 4, over.y + ((y - over.y) * i) / 4);
      await sleep(rand(18, 40));
    }
    pos = { x, y };
  };

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  /** 화면에 실제로 보이는가 (좌석 화면은 폰용·PC용 좌석표를 둘 다 그리고 하나를 숨김) */
  const shown = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const button = (re, root = document) => $$('button', root).filter(shown).find((b) => re.test(b.textContent.trim()));
  const path = () => window.location.pathname;
  const alertText = () => $$('[role=alert]').map((a) => a.textContent.trim()).filter(Boolean).pop();

  const center = (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2 + (style.mouse === 'human' ? rand(-r.width / 6, r.width / 6) : 0), y: r.top + r.height / 2 + (style.mouse === 'human' ? rand(-r.height / 6, r.height / 6) : 0) };
  };
  /**
   * 누를 칸이 화면에 다 보이게 부드럽게 스크롤 (아래 자막·오른쪽 패널에 가리지 않는 곳까지).
   * 12-03: 카드번호 칸처럼 아래쪽 칸이 반만 보인 채 입력됐다
   */
  const reveal = async (el) => {
    const r = el.getBoundingClientRect();
    const safeTop = 80;
    const safeBottom = innerHeight - 110; // 아래 자막 자리
    if (r.top >= safeTop && r.bottom <= safeBottom) {
      await sleep(style.steps === 'fast' ? 20 : 80);
      return;
    }
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: style.steps === 'fast' ? 'auto' : 'smooth' });
    // 스크롤이 다 끝날 때까지 (칸 위치가 더 안 바뀔 때까지, 최대 1.5초). 12-03: 멀리 내려가는 동안 커서가 먼저 가서
    // 카드번호 칸·커서가 화면 밖에 있었다
    let last = el.getBoundingClientRect().top;
    let still = 0;
    for (let t = 0; t < 1500 && still < 3; t += 50) {
      await sleep(50);
      const top = el.getBoundingClientRect().top;
      still = Math.abs(top - last) < 0.5 ? still + 1 : 0;
      last = top;
    }
  };
  const click = async (el, what) => {
    check();
    if (!shown(el) && el.dataset?.rec) el = $$(`[data-rec="${el.dataset.rec}"]`).find(shown) || el;
    await reveal(el);
    if (what) markEl(el, what);
    const { x, y } = center(el);
    await moveTo(x, y);
    if (style.mouse === 'human') await sleep(rand(40, 120));
    const c = cursor();
    c.classList.add('down');
    const opts = { bubbles: true, cancelable: true, clientX: x, clientY: y, view: window, detail: 1, pointerType: 'mouse' };
    el.dispatchEvent(new PointerEvent('pointerdown', opts));
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    el.dispatchEvent(new PointerEvent('pointerup', opts));
    el.dispatchEvent(new MouseEvent('mouseup', opts));
    el.dispatchEvent(new PointerEvent('click', opts));
    setTimeout(() => c.classList.remove('down'), 140);
    if (what) ui.log(`클릭: ${what}`);
    await sleep(style.steps === 'fast' ? 60 : rand(150, 300));
  };
  /** 누르는 모양만 (요청은 시나리오가 따로 보냄: 연타·일정 간격처럼 요청 시각을 정확히 맞춰야 할 때) */
  const tap = async (el) => {
    const { x, y } = center(el);
    if (Math.hypot(x - pos.x, y - pos.y) > 4) {
      const keep = style.mouse;
      style.mouse = 'teleport';
      await moveTo(x, y);
      style.mouse = keep;
    }
    const c = cursor();
    c.classList.add('down');
    setTimeout(() => c.classList.remove('down'), 70);
  };
  /**
   * 화면의 한 자리로 순간이동해 누른다 (버튼·링크·입력칸이 아닌 빈 자리만 — 화면을 바꾸지 않게).
   * 자동화 도구의 기본 클릭처럼 중간 점 없이 건너뛰어, 서버의 마우스 규칙(LINEAR_MOUSE)이 순간이동으로 센다
   */
  const jumpClick = async (x, y) => {
    check();
    const el = document.elementFromPoint(x, y);
    if (!el || el.closest('a,button,input,select,textarea,label,[role=button],[role=tab],[tabindex]')) return false;
    emit(x, y);
    pos = { x, y };
    const c = cursor();
    c.classList.add('down');
    const opts = { bubbles: true, cancelable: true, clientX: x, clientY: y, view: window, detail: 1, pointerType: 'mouse' };
    el.dispatchEvent(new PointerEvent('pointerdown', opts));
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    el.dispatchEvent(new PointerEvent('pointerup', opts));
    el.dispatchEvent(new MouseEvent('mouseup', opts));
    el.dispatchEvent(new PointerEvent('click', opts));
    setTimeout(() => c.classList.remove('down'), 120);
    await sleep(260);
    return true;
  };
  /**
   * 가짜 주소창에 주소를 직접 입력하는 장면 (키오스크 촬영엔 진짜 주소창이 없어서). 다 치면 그 주소로 이동
   */
  const typeAddress = async (to) => {
    let bar = document.getElementById('__screen_macro_addr');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = '__screen_macro_addr';
      bar.innerHTML = '<span class="lock">' + LOCK_SVG + '</span><span class="url"></span><span class="caret"></span>';
      document.body.appendChild(bar);
    }
    const url = bar.querySelector('.url');
    const full = location.host + to;
    url.textContent = '';
    bar.classList.add('show');
    await moveTo(innerWidth / 2 - 200, 40);
    for (let i = 1; i <= full.length; i++) {
      check();
      url.textContent = full.slice(0, i);
      await sleep(i < location.host.length ? 8 : 28);
    }
    await sleep(500);
    bar.classList.add('enter');
    await sleep(250);
    navigate(to);
    await sleep(700);
    bar.classList.remove('show', 'enter');
  };
  const type = async (el, text, perKey, what) => {
    await click(el, what);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    for (let i = 1; i <= text.length; i++) {
      check();
      setter.call(el, text.slice(0, i));
      el.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(perKey ?? (style.steps === 'fast' ? 8 : rand(15, 40)));
    }
  };
  /** 화면이 바뀔 때까지 (조건 함수가 값을 돌려줄 때까지) */
  const waitFor = async (fn, ms, what) => {
    const until = Date.now() + ms;
    for (;;) {
      check();
      const v = fn();
      if (v) return v;
      if (Date.now() > until) throw new Error(`${what}을(를) 기다리다 시간이 지났어요 (${path()})`);
      await sleep(100);
    }
  };

  /** 요청 기록에서 오류 코드 잡기 (화면 문구가 금방 사라지는 차단도 코드로 남김) */
  const watchCodes = () => {
    const since = new Date();
    const codes = [];
    const off = subscribeRequestLog((l) => {
      // 오른쪽 점수 패널의 조회(risk-live)는 빼고 (서버에 아직 없으면 2초마다 404)
      for (const e of l) if (e.at >= since && e.code && e.method !== 'GET' && !codes.includes(e.code)) codes.push(e.code);
    });
    return { codes, off: () => setTimeout(off, 1500) };
  };

  // ---------------------------------------------------------- 계정

  const paidIds = []; // 이 실행이 결제한 예약 (끝나면 돌려줄 표)
  let accounts = 0;
  /** 새 시험 계정을 만들고 (fresh면 새 기기로) 로그인 화면에 직접 입력해 로그인 */
  const post = async (url, body) => {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (r.status === 429) {
      const e = new Error('새 계정 만들기가 IP 가입 한도에 걸렸어요 (IP당 시간당 10번, 계정 하나에 2번). '
        + '관리자 화면 → 운영 설정 → "인증 제한 임시 해제"에서 이 PC를 풀고 다시 시작하세요');
      e.code = 'RATE_LIMITED';
      throw e;
    }
    if (!r.ok) throw new Error(`${j.message || r.status} (${url.split('/').pop()})`);
    return j;
  };
  /** 본인인증 + 가입만 (로그인은 안 함). 같은 이름·번호면 같은 명의(CI) */
  const signup = async (name, phone) => {
    const tag = Date.now().toString(36).slice(-6) + (accounts++).toString(36);
    const email = `macro${tag}@loadtest.example.com`;
    const v = await post('/api/v1/auth/verify', { name, phone, provider: 'MOCK_PASS' });
    await post('/api/v1/auth/signup', { verificationToken: v.verificationToken, email, password: MACRO_PASSWORD });
    return email;
  };
  /**
   * @param a.show 로그인 화면에 직접 입력하는 장면을 보여 줄지. 기본은 안 보여 줌 — 뒤에서 바로 로그인하고 검색 화면에서 시작
   *               (12-03 발표 영상 2분: 시나리오마다 8초씩 걸리던 장면. 계정을 바꾸는 게 핵심인 "계정 돌려쓰기"만 보여 줌)
   */
  const newAccount = async ({ fresh = true, name = '화면매크로', quick = false, phone: fixed, show = false } = {}) => {
    if (fresh) switchToFreshDevice();
    const phone = fixed || `010${String(Math.floor(10000000 + Math.random() * 89999999))}`;
    const email = await signup(name, phone);
    ui.log(`새 계정 ${email} / ${MACRO_PASSWORD}${fresh ? ' · 새 기기' : ' · 같은 기기'}`);
    if (!show && !/^\/($|\?)/.test(path())) {
      // 로그인이 필요한 화면(결제 결과 등)에서 로그아웃하면 앱이 "로그인하면 이 화면으로"(next)로 로그인 화면에 보내고,
      // 바로 로그인되면 그 화면으로 되돌아가 버린다 (12-03 카드 돌려쓰기: 두 번째 명의가 결제 결과 화면에 갇힘) → 먼저 검색 화면으로
      navigate('/');
      await sleep(400);
    }
    await logout().catch(() => {});
    if (!show) {
      await memberLogin(email, MACRO_PASSWORD);
      await waitFor(() => tokenClaims()?.role === 'MEMBER', 10000, '로그인');
      ui.patch(() => ({ memberId: tokenClaims()?.sub || null, account: email }));
      return { email, name, phone };
    }
    navigate('/login?next=/');
    const em = await waitFor(() => $('#em'), 10000, '로그인 화면');
    await type(em, email, quick ? 5 : undefined);
    await type($('#pw'), MACRO_PASSWORD, quick ? 5 : undefined);
    await click(button(/^로그인$/), '로그인');
    await waitFor(() => !path().startsWith('/login'), 15000, '로그인');
    ui.patch(() => ({ memberId: tokenClaims()?.sub || null, account: email }));
    return { email, name, phone };
  };

  // ---------------------------------------------------------- 예매 한 번

  const limitScope = () => {
    const m = document.body.textContent.match(/(한 번에|이 열차에서|오늘|이번 명절에) (\d+명까지 예매할 수 있어요|살 수 있는 매수를 다 썼어요)/);
    return m ? { '한 번에': 'PER_RESERVATION', '이 열차에서': 'PER_RUN', '오늘': 'PER_DAY', '이번 명절에': 'PER_HOLIDAY' }[m[1]] : null;
  };
  const SCOPE_KO = { PER_RESERVATION: '1회', PER_RUN: '열차당', PER_DAY: '하루', PER_HOLIDAY: '명절 전체' };

  /** 검색 화면으로 (오늘이 아니면 0시부터) */
  const toSearch = async (people = 1, date = o.date) => {
    navigate('/', { state: { q: { from: o.from, to: o.to, date, ...(date === seoulToday() ? {} : { time: '00:00' }), adult: String(people) } } });
    // 이미 검색 화면이면 앞 결과가 남아 있다가 다시 그려진다 → 예매 버튼이 보일 때까지 (열차가 없거나 다 못 사면 8초 뒤 그대로)
    await sleep(500);
    const until = Date.now() + 8000;
    for (;;) {
      check();
      if ($$('[data-run-id]').some((c) => button(/^예매하기$/, c)) || /조건에 맞는 열차가 없어요/.test(document.body.textContent)) break;
      if (Date.now() > until) {
        await waitFor(() => $('[data-run-id]') || /조건에 맞는 열차가 없어요/.test(document.body.textContent), 10000, '열차 목록');
        break;
      }
      await sleep(150);
    }
    await sleep(300);
  };

  /**
   * 검색 → 줄 서기 → 좌석 → (결제). 결과: paid · risk(위험 점수·단계 속도·이용 확인) · captcha · limit · blocked · none · held
   * @param a.runId    이 운행 (없으면 skip에 없는 첫 열차)
   * @param a.people   인원
   * @param a.card     결제 카드번호를 직접 넣기 (카드 돌려쓰기)
   * @param a.stopAt   'seats'면 좌석 화면에서 멈춤(시나리오가 이어서), 'pay'면 결제 화면에서 멈춤
   * @param a.quietCaptcha 결제 전 캡챠가 떠도 "막혔어요" 도장 없이 넘김 (캡챠 매크로가 가짜 토큰 실패에서 한 번만 띄우려고)
   * @param a.onSeats  좌석 화면에 왔을 때 시나리오가 할 일 (같은 좌석 노리기)
   */
  const buyOnce = async (a = {}) => {
    const people = a.people ?? 1;
    const label = a.label ?? '예매';
    const date = a.date ?? o.date;
    let id;
    if (a.direct) {
      // 검색 없이 대기열 주소로 바로 (운행 번호를 아는 매크로 — NO_SEARCH_ENTRY)
      id = String(a.direct);
      ui.step(`${label}: 검색 없이 ${id}번 운행 대기열 주소로 바로`);
      navigate(`/queue/${id}?from=${o.from}&to=${o.to}&adult=${people}&child=0&senior=0`);
    } else {
      ui.step(`${label}: 열차 검색 (${people}명)`);
      await toSearch(people, date);
      const skip = a.skip || [];
      const card = a.runId ? $(`[data-run-id="${a.runId}"]`) : $$('[data-run-id]').find((c) => !skip.includes(c.dataset.runId) && button(/^예매하기$/, c));
      if (!card) {
        ui.log(`${date}에는 더 살 열차가 없어요`);
        return { id: null, result: 'none' };
      }
      id = card.dataset.runId;
      const go = button(/^예매하기$/, card);
      if (!go) {
        ui.block(`이 열차는 지금 예매할 수 없어요 (${card.textContent.replace(/\s+/g, ' ').slice(0, 40)}…)`, 'other');
        return { id, result: 'blocked' };
      }
      await click(go, `${id}번 운행 예매하기`);
    }
    ui.step(`${label}: 줄 서는 중`);
    await waitFor(() => path().startsWith(`/runs/${id}/seats`) || alertText(), 180000, '줄 서기');
    if (!path().startsWith(`/runs/${id}/seats`)) {
      ui.block(alertText());
      return { id, result: 'blocked' };
    }
    ui.step(`${label}: 좌석 고르기`);
    await waitFor(() => $('button.seat'), 15000, '좌석표');
    await sleep(style.steps === 'fast' ? 300 : 700);
    if (a.onSeats) await a.onSeats({ runId: id, pass: loadPass(id) });
    if (a.stopAt === 'seats') return { id, result: 'seats' };
    const holdBtn = () => button(/좌석 잡기|석 더 골라|명까지 예매할 수 있어요|매수를 다 썼어요/);
    let hb = await waitFor(holdBtn, 5000, '좌석 잡기 버튼');
    if (/매수를 다 썼어요/.test(hb.textContent)) {
      const scope = limitScope() || 'PER_RUN';
      await moveTo(hb.getBoundingClientRect().left + 40, hb.getBoundingClientRect().top + 20);
      ui.block(`${hb.textContent.trim()} — ${SCOPE_KO[scope]} 매수 한도`, 'defense', 'LIMIT_' + scope.replace('PER_', ''));
      return { id, result: 'limit', scope };
    }
    if (/명까지 예매할 수 있어요/.test(hb.textContent)) {
      const scope = limitScope() || 'PER_RESERVATION';
      await moveTo(hb.getBoundingClientRect().left + 40, hb.getBoundingClientRect().top + 20);
      ui.block(`${people}명은 안 됨: "${hb.textContent.trim()}" — ${SCOPE_KO[scope]} 매수 한도`, 'defense', 'LIMIT_' + scope.replace('PER_', ''));
      const minus = $$('button[aria-label$="한 명 빼기"]').filter(shown)[0];
      for (let i = 0; i < 9 && /명까지 예매할 수 있어요/.test(holdBtn()?.textContent || ''); i++) await click(minus, i ? null : '인원 줄이기');
    }
    const need = Number((holdBtn().textContent.match(/(\d+)석 더/) || [])[1] || 0);
    const freeSeats = () => $$('button.seat.free').filter(shown).slice(0, need);
    let free = freeSeats();
    if (free.length < need) {
      // 지금 호차에 빈 좌석이 모자라면 넉넉한 다른 호차로 (사람처럼 호차를 옮기는 것, 방어에 막힌 게 아님)
      const pick = $$('[role=tablist][aria-label="호차"] [role=tab]').filter(shown)
        .filter((t) => t.getAttribute('aria-selected') !== 'true')
        .map((t) => ({ t, n: Number([...t.querySelectorAll('span')].pop()?.textContent || 0), first: /특실/.test(t.textContent) }))
        .filter((x) => x.n >= need)
        .sort((x, y) => x.first - y.first || y.n - x.n)[0];
      if (pick) {
        await click(pick.t, `${pick.t.textContent.match(/\d+호차/)?.[0] || '다른 호차'}로 옮김`);
        try {
          await waitFor(() => freeSeats().length >= need && freeSeats(), 5000, '다른 호차 좌석');
        } catch (e) {
          if (e instanceof Stopped) throw e;
        }
        free = freeSeats();
      }
    }
    if (free.length < need) {
      ui.block('이 호차에 빈 좌석이 모자라요', 'taken');
      return { id, result: 'blocked' };
    }
    for (const s of free) await click(s, null);
    ui.log(`좌석 ${need}석 고름`);
    // 사람은 좌석표를 보고 고르는 데 몇 초가 걸린다. fast는 1초 안에 (INHUMAN_STEP)
    if (style.steps === 'human') await wait(rand(1200, 1600)); // 1초는 넘게 (INHUMAN_STEP)
    hb = holdBtn();
    const w1 = watchCodes();
    await click(hb, '이 좌석 잡기');
    try {
      await waitFor(() => path().startsWith('/pay/') || (path().includes('/seats') && alertText()), 20000, '좌석 잡기');
    } finally {
      w1.off();
    }
    if (!path().startsWith('/pay/')) {
      const t = alertText();
      const code = w1.codes.find((c) => c !== 'REQUEST_IN_PROGRESS');
      ui.block(t, undefined, code);
      return { id, result: /이상 이용|제한/.test(t || '') ? 'risk' : 'blocked', code };
    }
    if (a.stopAt === 'pay') return { id, result: 'held', reservationId: path().split('/')[2] };
    return payHere({ id, label, card: a.card, need, decline: a.decline, quietCaptcha: a.quietCaptcha });
  };

  /** 지금 결제 화면에서 결제 (카드를 고르면 그 번호를 직접 입력) */
  const payHere = async ({ id, label = '예매', card, need = 1, decline = false, quietCaptcha = false }) => {
    ui.step(`${label}: 결제`);
    const pay = await waitFor(() => button(/결제하기$/), 15000, '결제 화면');
    if (card) {
      const cn = await waitFor(() => $('#cn'), 5000, '카드번호 칸');
      // 카드번호 칸은 결제 화면 맨 아래라 자막에 가리거나 겨우 보였다 (12-03 두 번 지적) → 결제 수단 칸 전체가 화면 가운데 오게 눈에 띄게 내려 줌
      ui.step(`${label}: 아래로 내려 카드번호 입력`);
      (cn.closest('section, .card') || cn).scrollIntoView({ block: 'center', behavior: 'smooth' });
      await wait(style.steps === 'fast' ? 300 : 1100);
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(cn, '');
      cn.dispatchEvent(new Event('input', { bubbles: true }));
      await type(cn, card, undefined, `카드번호 입력 (···· ${card.slice(-4)})`);
      ui.log(`카드 ···· ${card.slice(-4)} 직접 입력`);
    }
    // 사람은 결제 화면을 읽고 누른다. 그 사이 행동 로그·화면 녹화가 서버에 닿아 결제 직전 점수 계산(RiskScoreNow)이 본다
    if (style.steps === 'human') await wait(rand(2200, 2800));
    const w = watchCodes();
    await click(button(/결제하기$/) || pay, '결제하기');
    let seen = '';
    try {
      await waitFor(() => {
        const t = alertText();
        if (t) seen = t;
        return path().endsWith('/result') || t;
      }, 30000, '결제');
      await sleep(400);
    } finally {
      w.off();
    }
    const code = w.codes.find((c) => /PAYMENT|RISK|CAPTCHA|CARD|LIMIT/.test(c));
    if (!path().endsWith('/result')) {
      const t = alertText() || seen;
      if (code?.startsWith('PAYMENT_CAPTCHA') || /사람인지 한 번 확인/.test(t || '')) {
        // 캡챠 매크로는 캡챠를 보여 준 뒤 가짜 토큰 실패에서 한 번만 "막혔어요"를 띄운다 (12-04: 캡챠 확인 전에 도장이 한 번 더 나왔음)
        if (quietCaptcha) ui.log(t || '결제 전 캡챠');
        else ui.block(t || '결제 전 캡챠', 'defense', code || 'PAYMENT_CAPTCHA_REQUIRED');
        return { id, result: 'captcha', code };
      }
      ui.block(t, undefined, code);
      return { id, result: /이용 확인|이상 이용|제한/.test(t || '') ? 'risk' : code === 'PAYMENT_CARD_LINK_LIMIT' ? 'card' : 'blocked', code };
    }
    await waitFor(() => /표가 확정|확인하고 있어요|승인되지 않았어요/.test(document.body.textContent), 30000, '결제 결과');
    if (/승인되지 않았어요/.test(document.body.textContent)) {
      await sleep(300);
      if (code === 'PAYMENT_RISK_BLOCKED' || /이상 이용|제한/.test(seen)) {
        ui.block('이상 이용이 감지되어 결제가 제한되었어요 (잡아 둔 좌석은 풀림)', 'defense', 'PAYMENT_RISK_BLOCKED');
        return { id, result: 'risk', code: 'PAYMENT_RISK_BLOCKED' };
      }
      if (decline) {
        // 일부러 거절될 카드(끝자리 0)를 넣은 것 — 카드 대입 매크로. 방어에 막힌 게 아니라 카드사 거절
        ui.log(`카드 ···· ${String(card || '').slice(-4)} 거절됨 (카드 대입)`);
        return { id, result: 'declined', code };
      }
      ui.block(`결제가 승인되지 않았어요${seen ? ` — ${seen}` : ''}`, undefined, code);
      return { id, result: 'blocked', code };
    }
    paidIds.push(path().split('/')[2]);
    ui.patch((r) => ({ seats: (r.seats || 0) + need }));
    ui.log(`${id}번 운행 ${need}석 결제`);
    return { id, result: 'paid', seats: need, reservationId: path().split('/')[2] };
  };

  /** 산 표를 그 자리에서 취소 (사고 바로 취소 시나리오·끝난 뒤 돌려주기) */
  /** 화면에서 직접 취소: 예매 내역 → 그 표의 [취소] → 취소 시트 → [취소하기] 두 번 */
  const cancelOnScreen = async (reservationId, label = '') => {
    ui.step(`방금 산 표 바로 취소${label ? ` (${label})` : ''}: 예매 내역으로`);
    navigate('/reservations');
    const btn = await waitFor(() => button(/^취소$/), 15000, '예매 내역의 [취소]');
    await sleep(500);
    await click(btn, '이 표 취소');
    const go = await waitFor(() => button(/^취소하기$/), 15000, '취소 시트');
    await sleep(600);
    await click(go, '취소하기');
    const again = await waitFor(() => button(/한 번 더 누르면 취소돼요/), 5000, '한 번 더 확인');
    await click(again, '한 번 더 눌러 확정');
    await waitFor(() => /취소했어요/.test(document.body.textContent), 15000, '취소 완료');
    ui.log(`결제 직후 화면에서 취소${label ? ` (${label})` : ''}`);
    const i = paidIds.indexOf(String(reservationId));
    if (i >= 0) paidIds.splice(i, 1);
    await sleep(900);
  };
  const cancel = async (reservationId) => {
    await apiPost(`/api/v1/reservations/${reservationId}/cancel`);
    const i = paidIds.indexOf(String(reservationId));
    if (i >= 0) paidIds.splice(i, 1);
  };

  /** 끝나면 산 표 돌려주기 (기본 켬): 공용 서버의 좌석이 리허설마다 줄지 않게. 계정·케이스·녹화는 그대로 */
  const refund = async () => {
    if (o.refund === false || paidIds.length === 0) {
      if (paidIds.length) ui.log(`산 표 ${paidIds.length}건은 그대로 둠 (예매 내역에서 볼 수 있어요)`);
      return;
    }
    let ok = 0;
    const n = paidIds.length;
    for (const id of [...paidIds]) {
      try {
        await cancel(id);
        ok += 1;
      } catch (e) {
        ui.log(`예약 ${id} 취소 못 함: ${e.message || e}`);
      }
    }
    ui.log(`산 표 ${ok}/${n}건 취소 — 좌석을 돌려줬어요 (계정·케이스·녹화는 그대로)`);
  };

  /** 다음 날 열차로 넘어가기 (그날 살 열차가 없을 때) */
  const later = (date) => nextDay(date);

  return {
    o, ctl, style, check, wait, sleep, moveTo, click, tap, jumpClick, type, waitFor, $, $$, shown, button, path, alertText, watchCodes,
    newAccount, signup, buyOnce, payHere, cancel, cancelOnScreen, mark: markEl, typeAddress, navigate, savePass, clearPass, refund, toSearch, later, uuid, apiGet, apiPost, loadPass, SCOPE_KO, paidIds,
    restoreDevice, logout, tokenClaims,
  };
}
