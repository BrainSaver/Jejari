import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { get } from '../api/client.js';
import { seoulToday } from '../lib/time.js';
import { hm } from './fmt.js';
import { SCREEN_MACRO_EVENT } from './ScreenMacro.jsx';
import MacroIcon from './macro/MacroIcon.jsx';
import { SCENARIOS } from './macro/scenarios.js';

/**
 * 시연용 [매크로] 버튼 — 발표에서 "봇이 이렇게 들어오고, 이렇게 잡힌다"를 화면 하나로 보여 주려고 (2026-12-01).
 *
 * 봇은 Node·Playwright 프로그램이라 브라우저에서 못 돈다. 봇을 띄우는 실행기(loadtest/contest/web/macro.js)가 따로 있고,
 * 이 버튼은 실행기에 시작·로그·중지만 묻는다. 실행기는 두 곳에서 돈다.
 *
 * - **이 PC**: 봇 대회 진행 서버(`node loadtest/contest/web/server.js`, 127.0.0.1:8098). 이 PC·사설망 주소로 연 화면에서만
 * - **공용 서버**: 발표 때만 켜는 컨테이너(compose 프로필 demo). 같은 주소의 `/api/macro`. 꺼져 있으면 버튼이 사라진다.
 *   실행은 관리자(SUPERVISOR) 로그인 뒤에만.
 * - 어느 쪽이든 `?demo=1`로 한 번 연 브라우저만 실행기를 찾아본다(`?demo=0`이면 끔). 일반 이용자에게 안 보이게 하고,
 *   진행 서버가 없는 PC(팀원 로컬·E2E)에서 연결 실패가 콘솔 오류로 찍히지 않게 하려고 (2026-12-01: E2E 38건이 이것으로 실패)
 *   관리자 토큰은 이 창 안에서만 들고 있다 (사용자 화면의 회원 로그인과 섞지 않음)
 * - 공격 대상은 실행기의 BASE_URL 하나다 (화면이 주소를 바꿀 수 없음). 열차 목록은 이 앱의 공개 검색 API로 고른다
 * - **이 화면에서 보이는 매크로**(ScreenMacro.jsx, 12-01 밤): 실행기 없이 이 탭 안에서 빨간 커서가 진짜 버튼을 눌러 예매하고
 *   방어에 막히는 데까지 간다. 서버 봇은 브라우저가 없어 마우스를 보여 줄 수 없어서. `?demo=1`이면 실행기가 꺼져 있어도 버튼이 보인다
 */
const LOCAL_PAGE = /^(localhost|127\.0\.0\.1|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/;
const LOCAL = LOCAL_PAGE.test(location.hostname);
const RUNNER = LOCAL ? (import.meta.env.VITE_MACRO_URL || 'http://127.0.0.1:8098').replace(/\/+$/, '') : '';
const DEMO_KEY = 'jejari-demo';

/** ?demo=1로 한 번 연 브라우저만 (?demo=0이면 끔). 이 PC 주소도 같다 — 없는 진행 서버를 찾다 콘솔 오류를 남기지 않게 */
function demoOn() {
  try {
    const q = new URLSearchParams(location.search).get('demo');
    if (q === '1') localStorage.setItem(DEMO_KEY, '1');
    if (q === '0') localStorage.removeItem(DEMO_KEY);
    return localStorage.getItem(DEMO_KEY) === '1';
  } catch {
    return false;
  }
}
const claimsOf = (t) => {
  try {
    return JSON.parse(decodeURIComponent(escape(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')))));
  } catch {
    return {};
  }
};
const TAG_KEY = 'jejari-macro-tag';
const MODES = [['all', '가입하고 바로 예매'], ['signup', '명의만 미리 만들기'], ['buy', '만들어 둔 명의로 예매만']];

const newTag = () => 'm' + Date.now().toString(36).slice(-6);
/** 서울 날짜 + n일 (오늘 열차는 이미 떠난 게 많아 기본은 내일) */
const plusDays = (iso, n) => {
  const d = new Date(`${iso}T12:00:00+09:00`);
  d.setDate(d.getDate() + n);
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Seoul' });
};

/** 관리자 API를 이 화면에서 바로 (실행기 없이 명절 운행을 만들 때). 토큰은 매크로 창에서 로그인한 관리자 것 */
async function adminCall(token, method, path, body) {
  const r = await fetch(path, {
    method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const t = await r.text();
  let j = null;
  try { j = t ? JSON.parse(t) : null; } catch { /* 본문 없음 */ }
  if (!r.ok) throw new Error(`${j?.message || `관리자 API 오류 ${r.status}`} (${path.split('?')[0]})`);
  return j;
}
const kstNow = () => new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 19);

/** 명절 행사 운행 (1회 4·열차당 4·명절 8) — 실행기의 holidayRun과 같은 순서: 빈 날짜 찾기 → 행사 → 운행 → 판매 열기 */
async function holidayRunDirect(token) {
  const TRAIN = 1;
  let days = 70;
  let date = plusDays(seoulToday(), days);
  for (let i = 0; i < 30; i++) {
    const exist = await adminCall(token, 'GET', `/api/v1/admin/runs?from=${date}&to=${date}&trainId=${TRAIN}`);
    if (!exist?.length) break;
    days += 1;
    date = plusDays(seoulToday(), days);
  }
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(2, 12);
  const ev = await adminCall(token, 'POST', '/api/v1/admin/sale-events',
    { name: `demo-screen-${stamp}`, holidayFrom: date, holidayTo: date, saleOpenAt: kstNow(), status: 'OPEN' });
  const bulk = await adminCall(token, 'POST', '/api/v1/admin/runs', { trainId: TRAIN, from: date, to: date, saleEventId: ev.saleEventId });
  const runId = bulk?.created?.[0];
  if (!runId) throw new Error(`운행이 만들어지지 않았어요 (${date})`);
  let run = await adminCall(token, 'GET', `/api/v1/admin/runs/${runId}`);
  if (run.status === 'SCHEDULED') run = await adminCall(token, 'POST', `/api/v1/admin/runs/${runId}/open`, {});
  if (run.status !== 'ON_SALE') throw new Error(`판매 중이 아니에요 (${run.status})`);
  return { runId, runDate: date };
}

async function runner(path, body, token) {
  const r = await fetch(RUNNER + path, body === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `진행 서버 오류 ${r.status}`);
  return j;
}

/**
 * 버튼이 보이는 곳: ?demo=1로 연 브라우저, 또는 관리자 운영 설정 demo.macro_button = Y인 동안 모든 방문자 (팀장 요청 12-02:
 * "다른 사람들도 버튼만 누르면 바로"). [매크로 바로 실행]은 설정 창 없이 기본값(서울→부산 내일 첫 열차, 9명, 빠르게,
 * 실행기가 켜져 있으면 일반 사람 10명 동시)으로 화면 매크로를 바로 시작하고, [설정]은 지금까지의 설정 창.
 */
export default function MacroButton() {
  const [on, setOn] = useState(demoOn);
  const [info, setInfo] = useState(null); // 실행기 응답 (서버 봇·일반 사람 동시 예매는 이게 있어야)
  const [open, setOpen] = useState(null); // null | 'auto' | 'settings'
  const [probing, setProbing] = useState(false);
  useEffect(() => {
    if (on) return undefined;
    let alive = true;
    fetch('/api/v1/demo/config', { headers: { Accept: 'application/json' } })
      .then((r) => (r.ok ? r.json() : null))
      .then((c) => alive && c?.macroButton && setOn(true))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [on]);
  if (!on) return null;
  // 실행기가 켜져 있는지 먼저 물어 보고(최대 2초) 창을 연다 — 바로 실행이 일반 사람 동시 예매를 넣을지 정하려고
  const openAs = async (mode) => {
    setProbing(true);
    const s = await Promise.race([runner('/api/macro').catch(() => null), sleep(2000).then(() => null)]);
    setInfo(s);
    setProbing(false);
    setOpen(mode);
  };
  return (
    <>
      <button type="button" className="sb-macro go" disabled={probing} onClick={() => openAs('auto')}>
        <MacroIcon name="all" />{probing ? '준비 중…' : '매크로 바로 실행'}{info?.running ? ' · 실행 중' : ''}
      </button>
      <button type="button" className="sb-macro" aria-haspopup="dialog" aria-label="매크로 설정" title="매크로 설정"
        disabled={probing} onClick={() => openAs('settings')}>
        <MacroIcon name="gear" />
      </button>
      {open && <MacroDialog runnerOk={!!info} auto={open === 'auto'} onClose={() => setOpen(null)} />}
    </>
  );
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function MacroDialog({ runnerOk, auto = false, onClose }) {
  const [where, setWhere] = useState('screen'); // screen: 이 탭에서 빨간 커서 · server: 실행기의 봇
  const [wantAdmin, setWantAdmin] = useState(false); // 화면 매크로에서 명절 운행을 만들려고 관리자 로그인을 띄움
  const [st, setSt] = useState(null);
  const [lines, setLines] = useState([]);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [stations, setStations] = useState([]);
  const [runs, setRuns] = useState(null);
  const [f, setF] = useState(() => {
    let tag = '';
    try { tag = localStorage.getItem(TAG_KEY) || ''; } catch { /* 저장 못 하는 브라우저 */ }
    return { bot: 'botb', style: 'big', from: '', to: '', date: plusDays(seoulToday(), 1), runId: '', accounts: 3, seats: 2, mode: 'all',
      tag: tag || newTag(), fast: true, show: false, relax: true, humans: 10,
      people: 9, kind: 'all', refund: true, screenHumans: 0 }; // 일반 사람 동시 예매는 설정에서 고를 때만 (12-02 리메이크: 목적이 "막히는 방식 보여 주기"로 바뀜)
  });
  const set = (k, v) => setF((x) => ({ ...x, [k]: v }));
  const logBox = useRef(null);
  const [token, setToken] = useState(null); // 공용 서버: 이 창에서 로그인한 관리자 토큰 (저장하지 않음)
  const [pendingKind, setPendingKind] = useState(null); // 관리자 로그인 뒤 이어서 시작할 매크로 (캡챠·전부)
  const [login, setLogin] = useState({ id: '', pw: '' });

  // 처음 상태 (로그인이 필요한지)
  useEffect(() => {
    if (runnerOk) runner('/api/macro').then(setSt).catch(setError);
  }, [runnerOk]);
  // 결제 전 캡챠가 켜져 있으면 새로 만든 봇·가짜 사람 계정(가입 7일 이내)은 모두 결제 직전에 막힌다 → 미리 알림
  const [captchaOn, setCaptchaOn] = useState(false);
  useEffect(() => {
    get('/api/v1/captcha/config').then((c) => setCaptchaOn(!!c?.enabled)).catch(() => {});
  }, []);
  const needLogin = !!st?.needLogin;
  // 고른 봇이 이 실행기에 없으면(공용 서버는 사재기·botrotate만) 첫 봇으로
  useEffect(() => {
    const ok = (st?.bots || []).filter((b) => b.ok);
    if (ok.length && !ok.some((b) => b.name === f.bot)) setF((x) => ({ ...x, bot: ok[0].name, seats: Math.min(x.seats, ok[0].maxSeats || 4) }));
  }, [st?.bots]);

  // 상태·로그 실시간 (실행기 SSE). 공용 서버는 관리자 로그인 뒤 로그 보기 표를 받아서
  const ready = where === 'server' && !!st && (!needLogin || !!token);
  useEffect(() => {
    if (!ready) return undefined;
    let es = null;
    let alive = true;
    (async () => {
      const q = needLogin ? `?ticket=${encodeURIComponent((await runner('/api/macro/ticket', {}, token)).ticket)}` : '';
      if (!alive) return;
      es = new EventSource(RUNNER + '/api/macro/events' + q);
      es.onmessage = (e) => {
        const ev = JSON.parse(e.data);
        if (ev.type === 'state') setSt(ev.state);
        if (ev.type === 'log') setLines((l) => [...l.slice(-399), ev.line]);
      };
      es.onerror = () => setError(new Error(LOCAL
        ? '진행 서버와 연결이 끊겼어요. node loadtest/contest/web/server.js 가 켜져 있는지 보세요.'
        : '매크로 실행기와 연결이 끊겼어요. 서버에서 꺼졌을 수 있어요.'));
    })().catch(setError);
    return () => {
      alive = false;
      es?.close();
    };
  }, [ready, needLogin, token]);

  const doLogin = async (e) => {
    e.preventDefault();
    setError(null);
    try {
      const r = await fetch('/api/v1/admin/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
        body: JSON.stringify({ loginId: login.id.trim(), password: login.pw }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.message || `관리자 로그인 실패 (${r.status})`);
      if (claimsOf(j.accessToken).adm !== 'SUPERVISOR') throw new Error('매크로는 SUPERVISOR 관리자만 돌릴 수 있어요');
      setToken(j.accessToken);
      setLogin({ id: '', pw: '' });
      setWantAdmin(false);
    } catch (err) {
      setError(err);
    }
  };
  useEffect(() => {
    if (logBox.current) logBox.current.scrollTop = logBox.current.scrollHeight;
  }, [lines]);

  // 역 목록 (서울 → 부산 기본)
  useEffect(() => {
    get('/api/v1/stations').then((list) => {
      setStations(list);
      const id = (n) => list.find((s) => s.stationName === n)?.stationId;
      setF((x) => ({ ...x, from: x.from || id('서울') || list[0]?.stationId || '', to: x.to || id('부산') || list[1]?.stationId || '' }));
    }).catch(setError);
  }, []);

  // 날짜·구간이 바뀌면 열차 다시 찾기
  useEffect(() => {
    if (!f.from || !f.to || !f.date || f.from === f.to) return undefined;
    let alive = true;
    setRuns(null);
    get(`/api/v1/runs?${new URLSearchParams({ from: f.from, to: f.to, date: f.date })}`)
      .then((list) => {
        if (!alive) return;
        setRuns(list);
        setF((x) => ({ ...x, runId: list.some((r) => String(r.runId) === String(x.runId)) ? x.runId : String(list.find((r) => r.bookable)?.runId || '') }));
      })
      .catch((e) => alive && (setRuns([]), setError(e)));
    return () => {
      alive = false;
    };
  }, [f.from, f.to, f.date]);

  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const running = !!st?.running;
  const bot = st?.bots?.find((b) => b.name === f.bot);
  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      try { localStorage.setItem(TAG_KEY, f.tag); } catch { /* 저장 못 해도 진행 */ }
      await runner('/api/macro/start', { ...f, runId: f.mode === 'signup' ? null : Number(f.runId) }, token);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  const stop = () => runner('/api/macro/stop', {}, token).catch(setError);
  // 사재기는 명절 행사 운행에서 막힌다 (일반 운행은 1회 9석·열차당 10석이라 잘 안 막힘)
  const [making, setMaking] = useState(false);
  const makeHolidayRun = async () => {
    // 화면 매크로: 이 PC 진행 서버(.env 관리자)가 있으면 그걸로, 없으면 이 창에서 로그인한 관리자로 관리자 API를 바로
    const direct = where === 'screen' && !(runnerOk && st && !needLogin);
    if (direct && !token) {
      setWantAdmin(true);
      return;
    }
    setMaking(true);
    setError(null);
    try {
      const r = direct ? await holidayRunDirect(token) : await runner('/api/macro/holiday-run', {}, token);
      setF((x) => ({ ...x, date: r.runDate, runId: String(r.runId), mode: x.mode === 'signup' ? 'all' : x.mode }));
    } catch (e) {
      setError(e);
    } finally {
      setMaking(false);
    }
  };
  const cur = st?.current;
  // 화면 매크로와 같이 예매할 일반 사람: 실행기(이 PC 진행 서버·공용 서버 demo 컨테이너)가 사람 무리를 같은 열차에 띄운다.
  // 실행기가 없으면 못 씀. 공용 서버는 관리자(SUPERVISOR) 로그인이 있어야
  const screenHumans = runnerOk && st ? f.screenHumans : 0;
  const [startingScreen, setStartingScreen] = useState(false);
  // 화면 매크로: (고르면) 일반 사람을 먼저 띄우고, 창을 닫고 이 탭에서 시작 (ScreenMacro가 받음)
  const startScreen = async (kindArg) => {
    const kind = typeof kindArg === 'string' ? kindArg : f.kind;
    // 캡챠 시나리오는 그 동안만 결제 전 캡챠를 켰다 끈다 (관리자 운영 설정) → 관리자 로그인 먼저, 로그인하면 이어서 시작
    if ((kind === 'captcha' || kind === 'all') && !token) {
      setPendingKind(kind);
      setWantAdmin(true);
      return;
    }
    if (screenHumans && needLogin && !token) {
      setWantAdmin(true);
      return;
    }
    setError(null);
    setStartingScreen(true);
    // 실행기가 있으면 이 브라우저 주소의 가입 한도를 먼저 1시간 풀어 둔다 (실행마다 새 계정 → 한 시간에 5번째부터 429였음).
    // 실패해도 시작은 한다 (실행기에 관리자 계정이 없거나 이미 풀려 있음)
    if (runnerOk && st && (!needLogin || token)) await runner('/api/macro/relax', {}, token).catch(() => {});
    // 앞 화면 매크로의 일반 사람 무리가 아직 사는 중이면 멈추고 시작 (12-02: 안 멈추면 "이미 돌고 있습니다"로 다시 실행이 안 됐다).
    // 그래도 못 띄우면 매크로만 시작하고 패널에 이유를 남긴다
    let humans = screenHumans;
    let note = null;
    if (humans) {
      try {
        let s = await runner('/api/macro').catch(() => null);
        if (s?.running && s.current?.bot === 'humans') {
          await runner('/api/macro/stop', {}, token).catch(() => {});
          for (let i = 0; i < 30 && s?.running; i++) {
            await sleep(500);
            s = await runner('/api/macro').catch(() => null);
          }
        }
        await runner('/api/macro/humans', { runId: Number(f.runId), from: f.from, to: f.to, humans }, token);
      } catch (e) {
        humans = 0;
        note = `일반 사람 동시 예매는 빼고 시작해요 (${e.message || e})`;
      }
    }
    window.dispatchEvent(new CustomEvent(SCREEN_MACRO_EVENT, { detail: {
      from: f.from, to: f.to, date: f.date, runId: String(f.runId), people: f.people, kind, refund: f.refund,
      humans, runner: RUNNER, runnerToken: token, adminToken: token, note,
    } }));
    onClose();
  };
  useEffect(() => {
    if (token && pendingKind) {
      const kind = pendingKind;
      setPendingKind(null);
      startScreen(kind);
    }
  }, [token, pendingKind]); // eslint-disable-line react-hooks/exhaustive-deps

  // [매크로 바로 실행]: 설정 없이 매크로 종류만 고르면 바로 시작 (12-02 리메이크: 목적 = 막히는 방식을 하나씩 보여 주기)
  const autoNote = null;
  const canStart = !!f.runId && !!f.from && !!f.to && !startingScreen && !(!!screenHumans && running && cur?.bot !== 'humans');
  const kinds = (onPick, selected) => (
    <div className="mc-kinds" role="group" aria-label="매크로 종류">
      {[...SCENARIOS, { id: 'all', icon: 'all', title: '전부 차례로', what: '방어 층이 다른 6가지를 예매 흐름 순서로 (줄 안 서기 → 사재기 → 1초 만에 → 계정 돌려쓰기 → 카드 돌려쓰기 → 캡챠), 나머지는 마지막에 글로', expect: '막히는 방식 전부' }].map((s, i) => (
        <button key={s.id} type="button" className={'mc-kind' + (s.rule || s.scoreOnly ? ' score' : s.id === 'all' ? ' all' : ' instant') + (selected === s.id ? ' on' : '')}
          disabled={onPick !== null && !canStart} aria-pressed={selected === s.id} onClick={() => (onPick ? onPick(s.id) : set('kind', s.id))}>
          <span className="mc-kind-ico" aria-hidden="true"><MacroIcon name={s.icon} /></span>
          <span className="mc-kind-txt">
            <b>{s.rule ? `${i + 1}. ` : ''}{s.title}{s.solo && <> <MacroIcon name="alert" /></>}</b>
            <span>{s.what}</span>
            <span className="mc-kind-exp">→ {s.expect}</span>
          </span>
        </button>
      ))}
    </div>
  );

  const picker = (
    <>
    <div className="mc-grid">
      <label>출발<select value={f.from} onChange={(e) => set('from', e.target.value)}>
        {stations.map((s) => <option key={s.stationId} value={s.stationId}>{s.stationName}</option>)}
      </select></label>
      <label>도착<select value={f.to} onChange={(e) => set('to', e.target.value)}>
        {stations.map((s) => <option key={s.stationId} value={s.stationId}>{s.stationName}</option>)}
      </select></label>
      <label>날짜<input type="date" value={f.date} min={seoulToday()} onChange={(e) => set('date', e.target.value)} /></label>
      {where === 'server' && <label>방식<select value={f.mode} onChange={(e) => set('mode', e.target.value)}>
        {MODES.map(([v, t]) => <option key={v} value={v}>{t}</option>)}
      </select></label>}
    </div>

    {(where === 'screen' || f.mode !== 'signup') && (
      <fieldset className="mc-runs">
        <legend>열차</legend>
        {runs === null && <p className="mut">열차를 찾는 중…</p>}
        {runs && !runs.length && <p className="mut">이 날짜·구간에 열차가 없어요.</p>}
        {runs && runs.length > 0 && !runs.some((r) => r.bookable) && <p className="mut">지금 예매할 수 있는 열차가 없어요 (이미 떠났거나 판매 전). 다른 날짜를 고르세요.</p>}
        {runs && runs.map((r) => {
          const left = Object.values(r.remaining || {}).reduce((a, n) => a + (n || 0), 0);
          return (
            <label key={r.runId} className={'mc-run' + (String(f.runId) === String(r.runId) ? ' on' : '')}>
              <input type="radio" name="mc-run" checked={String(f.runId) === String(r.runId)} disabled={!r.bookable} onChange={() => set('runId', String(r.runId))} />
              <span className="num">{hm(r.departureAt)}</span>
              <span className="grow">{r.trainNo} {r.trainKind}</span>
              <span className="mut">{r.bookable ? `남은 ${left}석` : '예매 불가'} · 운행 {r.runId}</span>
            </label>
          );
        })}
      </fieldset>
    )}
    </>
  );

  const box = (
    <div className="dlg-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dlg macro" role="dialog" aria-modal="true" aria-labelledby="mc-title">
        <header>
          <h2 id="mc-title">시연용 매크로</h2>
          <button type="button" className="x" aria-label="닫기" onClick={onClose}>×</button>
        </header>
        <div className="mc-where" role="radiogroup" aria-label="어디서 돌릴까">
          <label className={where === 'screen' ? 'on' : ''}>
            <input type="radio" name="mc-where" checked={where === 'screen'} onChange={() => setWhere('screen')} />
            <b>이 화면에서 보이는 매크로</b><span>빨간 커서가 이 탭의 버튼을 직접 눌러 예매하고, 막히는 데까지</span>
          </label>
          <label className={(where === 'server' ? 'on' : '') + (runnerOk ? '' : ' off')}>
            <input type="radio" name="mc-where" checked={where === 'server'} disabled={!runnerOk} onChange={() => setWhere('server')} />
            <b>서버 봇</b><span>{runnerOk ? '사재기·botrotate 등을 여러 명의로 + 일반 사람 동시 예매 (화면 없음)' : '매크로 실행기가 꺼져 있어 쓸 수 없어요'}</span>
          </label>
        </div>
        {autoNote && <div className="alert amber" role="status">{autoNote}</div>}
        {where === 'server' && <p className="mc-warn">발표 시연용이에요. {LOCAL ? <>이 PC의 진행 서버가 <b>{st?.baseUrl || '앱'}</b>에</> : <>서버의 매크로 실행기가 <b>이 사이트</b>에</>} 봇을 보내요. 결과는 관리자 화면의 위험 사용자·케이스에서 봐요.</p>}
        {error && <div className="alert stop" role="alert">{error.message}</div>}
        {where === 'server' && st?.contestRunning && <div className="alert amber">봇 대회가 진행 중이라 매크로를 시작할 수 없어요.</div>}
        {captchaOn && (
          <div className="alert amber">
            <span><b>결제 전 캡챠가 켜져 있어요.</b> 매크로가 만드는 봇과 가짜 사람은 모두 방금 가입한 계정이라(가입 7일 이내) 결제 직전 캡챠에서 <b>둘 다</b> 막혀요
              (`PAYMENT_CAPTCHA_REQUIRED`). 진짜 사람은 풀 수 있지만 가짜 사람 스크립트는 못 풀어요.
              봇과 사람을 비교하려면 관리자 운영 설정에서 <code>payment.captcha_enabled</code>를 <b>N</b>으로, 캡챠로 막히는 장면을 보여 줄 땐 <b>Y</b>로 두세요.</span>
          </div>
        )}

        {((where === 'server' && needLogin) || (where === 'screen' && wantAdmin)) && !token && (
          <form className="mc-login" onSubmit={doLogin}>
            <p>{where === 'screen' ? <>명절 운행 만들기, 일반 사람 동시 예매, <b>캡챠 매크로</b>(그 동안만 결제 전 캡챠를 켰다 끔)는 <b>관리자(SUPERVISOR)</b>만 할 수 있어요.</> : <>매크로는 <b>관리자(SUPERVISOR)</b>만 돌릴 수 있어요.</>} 관리자 계정으로 로그인하세요. (이 창을 닫으면 로그인도 사라져요)</p>
            <div className="mc-grid">
              <label>관리자 ID<input autoComplete="username" value={login.id} onChange={(e) => setLogin({ ...login, id: e.target.value })} required /></label>
              <label>비밀번호<input type="password" autoComplete="current-password" value={login.pw} onChange={(e) => setLogin({ ...login, pw: e.target.value })} required /></label>
            </div>
            <footer>
              <button type="button" className="pill" onClick={where === 'screen' ? () => setWantAdmin(false) : onClose}>{where === 'screen' ? '취소' : '닫기'}</button>
              <button type="submit" className="pill on">관리자 로그인</button>
            </footer>
          </form>
        )}

        {where === 'screen' && auto && !(wantAdmin && !token) && (
          <>
            <p className="mc-warn">고르면 바로 시작해요. 이 탭 안에서 <b className="mc-red">빨간 커서</b>가 새 시험 계정으로 진짜 버튼을 눌러,
              그 매크로가 <b>우리 방어 어디에 막히는지</b>까지 보여 줘요. 오른쪽에는 케이스를 여는 규칙 8개의 점수가 실시간으로 올라가요.
              지금 로그인한 회원은 로그아웃되고, 끝나면 이 계정 로그인 화면으로 돌아와요.</p>
            {!f.runId && <p className="mut">{runs === null ? '열차를 찾는 중…' : `${f.date}에 예매할 수 있는 열차가 없어요. [매크로 설정]에서 날짜·열차를 고르세요.`}</p>}
            {kinds(startScreen)}
            <p className="mut" style={{ fontSize: 13 }}>1~8은 점수 규칙(하나만 걸려도 케이스 → 결제 멈춤), 나머지는 그 자리에서 바로 거절하는 방어예요.
              느린 마우스(캡챠)·카드 돌려쓰기는 운영 설정이 켜져 있어야 막혀요 (<code>payment.captcha_enabled</code>, <code>payment.max_ci_per_card</code>).</p>
          </>
        )}

        {where === 'screen' && !auto && !(wantAdmin && !token) && (
          <>
            <p className="mc-warn">이 탭 안에서 <b className="mc-red">빨간 커서</b>가 진짜 버튼을 눌러, 고른 매크로가 우리 방어 어디에 막히는지까지 보여 줘요.
              시나리오마다 새 시험 계정·새 기기를 쓰고, 끝나면 산 표를 돌려준 뒤 원래 계정 로그인 화면으로 돌아와요.</p>
            {kinds(null, f.kind)}
            {picker}
            <div className="alert amber" style={{ flexWrap: 'wrap', gap: 8 }}>
              <span className="grow">사재기는 <b>명절 행사 운행</b>(1회 4석·열차당 4석·명절 8석)이어야 한도에 막히는 장면이 잘 보여요.</span>
              <button type="button" className="pill on" disabled={making} onClick={makeHolidayRun}>{making ? '만드는 중…' : '명절 운행 만들기'}</button>
            </div>
            <div className="mc-grid">
              <label>사재기 처음 인원<select value={f.people} onChange={(e) => set('people', Number(e.target.value))}>
                {[2, 4, 6, 9].map((n) => <option key={n} value={n}>{n}명</option>)}
              </select></label>
              <label>끝나면<select value={f.refund ? 'yes' : 'no'} onChange={(e) => set('refund', e.target.value === 'yes')}>
                <option value="yes">산 표 돌려주기 (좌석 반환, 녹화는 남음)</option>
                <option value="no">산 표 그대로 두기</option>
              </select></label>
              <label>같이 예매할 일반 사람<select value={screenHumans} disabled={!runnerOk || !st} onChange={(e) => set('screenHumans', Number(e.target.value))}>
                {[0, 5, 10, 20].map((n) => <option key={n} value={n}>{n ? `${n}명 (같은 열차를 동시에)` : '없음 (매크로만)'}</option>)}
              </select></label>
            </div>
            <p className="mut" style={{ fontSize: 13 }}>
              {runnerOk && st
                ? <>일반 사람은 실행기가 처음 고른 열차에 띄워요. 사람처럼 둘러보고 쉬면서 사서 매크로보다 늦게 끝나요. 사람이 산 표는 돌려주지 않아요.
                  {needLogin && !token && <> 시작하면 관리자 로그인을 먼저 물어요.</>}</>
                : <>매크로 실행기가 꺼져 있어 일반 사람 동시 예매는 못 써요 (이 PC는 진행 서버, 공용 서버는 demo 컨테이너).</>}
            </p>
            <footer>
              <button type="button" className="pill" onClick={onClose}>닫기</button>
              <button type="button" className="pill on" disabled={!canStart} onClick={startScreen}>
                {startingScreen ? '일반 사람 띄우는 중…' : screenHumans && running ? (cur?.bot === 'humans' ? '앞 일반 사람 멈추고 시작' : '실행기가 다른 실행 중') : '화면 매크로 시작'}
              </button>
            </footer>
          </>
        )}
        {ready && !running && (
          <>
            <fieldset className="mc-bots">
              <legend>봇 고르기</legend>
              {(st?.bots || []).map((b) => (
                <label key={b.name} className={'mc-bot' + (f.bot === b.name ? ' on' : '') + (b.ok ? '' : ' off')}>
                  <input type="radio" name="mc-bot" checked={f.bot === b.name} disabled={!b.ok} onChange={() => setF((x) => ({ ...x, bot: b.name, seats: Math.min(x.seats, b.maxSeats || 4) }))} />
                  <span>
                    <b>{b.name === 'hoard' ? '사재기' : b.name}</b> · {b.title}<br />
                    <span className="mut">{b.what}</span><br />
                    <span className="mc-exp">걸려야 할 것: {b.expect}</span>
                    {!b.ok && <><br /><span className="mc-bad">돌릴 수 없음: {b.problem}</span></>}
                  </span>
                </label>
              ))}
              {st && !st.bots?.length && <p className="mut">loadtest/contest에서 botb·botc·botrotate를 찾지 못했어요.</p>}
            </fieldset>

            {f.bot === 'hoard' && bot?.styles && (
              <fieldset className="mc-bots">
                <legend>사재기 방식</legend>
                {Object.entries(bot.styles).map(([k, s]) => (
                  <label key={k} className={'mc-bot' + (f.style === k ? ' on' : '')}>
                    <input type="radio" name="mc-style" checked={f.style === k} onChange={() => set('style', k)} />
                    <span><b>{s.title}</b><br /><span className="mut">{s.what}</span></span>
                  </label>
                ))}
                <div className="alert amber" style={{ flexWrap: 'wrap', gap: 8 }}>
                  <span className="grow">일반 운행은 1회 9석·열차당 10석까지라 사재기가 잘 안 막혀요. 막히는 걸 보여 주려면
                    <b> 명절 행사 운행</b>(1회 4석·열차당 4석·명절 8석)을 쓰세요.</span>
                  <button type="button" className="pill on" disabled={making} onClick={makeHolidayRun}>{making ? '만드는 중…' : '명절 운행 만들기'}</button>
                </div>
              </fieldset>
            )}

            {picker}


            <div className="mc-grid">
              <label>명의 수<select value={f.accounts} onChange={(e) => set('accounts', Number(e.target.value))}>
                {[1, 2, 3, 4, 5, 6].map((n) => <option key={n} value={n}>{n}명</option>)}
              </select></label>
              <label>{f.bot === 'hoard' ? '한 번에 잡을 좌석' : '명의당 좌석'}<select value={f.seats} onChange={(e) => set('seats', Number(e.target.value))}>
                {Array.from({ length: bot?.maxSeats || 4 }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n}석</option>)}
              </select></label>
              <label>같이 예매할 일반 사람<select value={f.mode === 'signup' ? 0 : f.humans} disabled={f.mode === 'signup'} onChange={(e) => set('humans', Number(e.target.value))}>
                {[0, 5, 10, 20, 30].map((n) => <option key={n} value={n}>{n ? `${n}명 (동시에)` : '없음'}</option>)}
              </select></label>
              <label className="wide">태그 (같은 명의를 다시 쓰려면 같게)
                <span className="row" style={{ gap: 6 }}>
                  <input value={f.tag} maxLength={7} onChange={(e) => set('tag', e.target.value.toLowerCase().replace(/[^a-z0-9]/g, ''))} />
                  <button type="button" className="pill" onClick={() => set('tag', newTag())}>새로</button>
                </span>
              </label>
            </div>
            <div className="mc-checks">
              <label><input type="checkbox" checked={f.fast} onChange={(e) => set('fast', e.target.checked)} /> 시연용으로 빠르게 (계정 사이 기다림을 줄임)</label>
              {LOCAL && (f.bot === 'botb' || f.bot === 'botc') && <label><input type="checkbox" checked={f.show} onChange={(e) => set('show', e.target.checked)} /> 봇 브라우저 창 보이기</label>}
              <label><input type="checkbox" checked={f.relax} onChange={(e) => set('relax', e.target.checked)} /> 가입 한도를 봇 주소만 1시간 풀기 (명의를 여러 개 만들 때)</label>
            </div>
            <footer>
              <button type="button" className="pill" onClick={onClose}>닫기</button>
              <button type="button" className="pill on" disabled={busy || making || !bot?.ok || st?.contestRunning || !f.tag || (f.mode !== 'signup' && !f.runId)} onClick={start}>
                {busy ? '시작하는 중…' : '매크로 시작'}
              </button>
            </footer>
          </>
        )}

        {ready && cur && (
          <section className="mc-run-now" aria-live="polite">
            <div className="row">
              <b className="grow">{cur.bot === 'hoard' ? '사재기' : cur.bot} · {cur.title}</b>
              <span className={'st ' + (running ? 'amber' : cur.code === 0 ? 'go' : 'stop')}>{running ? '실행 중' : cur.stopped ? '멈춤' : cur.code === 0 ? '끝남' : `끝남(${cur.code})`}</span>
            </div>
            <div className="mut" style={{ fontSize: 13.5 }}>태그 {cur.tag} · 운행 {cur.runId || '-'} · 명의 {cur.accounts} × {cur.seats}석{cur.humans ? ` · 일반 사람 ${cur.humans}명 동시에` : ''}</div>
            {cur.compare && (cur.compare.humans || cur.compare.macro?.seats != null) && (
              <table className="mc-compare">
                <thead><tr><th /><th>노린 좌석</th><th>산 좌석</th><th>표를 받은 사람</th></tr></thead>
                <tbody>
                  {cur.compare.macro && (
                    <tr className="bot">
                      <th>매크로 · {cur.compare.macro.title}</th>
                      <td>{cur.compare.macro.tried}석 (명의 {cur.compare.macro.accounts})</td>
                      <td><b>{cur.compare.macro.seats ?? '?'}석</b></td>
                      <td>—</td>
                    </tr>
                  )}
                  {cur.compare.humans && (
                    <tr className="human">
                      <th>일반 사람 {cur.compare.humans.people}명</th>
                      <td>—</td>
                      <td><b>{cur.compare.humans.seats}석</b></td>
                      <td><b>{cur.compare.humans.got}</b> / {cur.compare.humans.people}명</td>
                    </tr>
                  )}
                </tbody>
              </table>
            )}
            <pre ref={logBox} className="mc-log">{lines.join('\n') || '로그를 기다리는 중…'}</pre>
            {running && <button type="button" className="pill" onClick={stop}>멈추기</button>}
          </section>
        )}
      </div>
    </div>
  );
  return createPortal(box, document.querySelector('.user') || document.body);
}
