import { useEffect, useRef, useState } from 'react';
import { useOutletContext, useSearchParams } from 'react-router';
import { get } from '../api/client.js';
import { usePolling } from '../hooks/usePolling.js';
import FlowMap from './FlowMap.jsx';
import Icon from './Icon.jsx';
import LoadTestPanel, { VERIFIED, jobText, useLoadTest } from './LoadTestPanel.jsx';
import { hasRole } from './useAdminAuth.js';
import { useDemoAgent } from './useDemoAgent.js';

/**
 * A-14 빅데이터 시연. 발표 영상을 찍는 화면.
 *
 *   [접속 몰림 시험]  접어 둘 수 있는 설정 칸. 게이지(상한 = 실측해 버틴 값) → 이 PC 실행기가 k6를 대신 돌림 (터미널 없이)
 *   [위] 실제 사용자 화면 (같은 사이트를 iframe으로) — 발표자가 직접 예매한다
 *   [아래] 빅데이터 관제 대시보드 — 그 순간 서버로 몰리는 트래픽·대기열·좌석·행동 로그 적재
 *
 * 값은 모두 실제 서버 지표다 (A-10과 같은 API: /admin/traffic · /admin/traffic/flow, A-04: /admin/dashboard/runs/{id}).
 * 꾸민 숫자는 없다. 시연용으로 바꾸는 것은 화면 배치와 갱신 주기(3초)뿐.
 */
const SPLIT_KEY = 'jejari.bigdata.split';
const FOLD_KEY = 'jejari.bigdata.fold';
const KEEP_SEC = 600; // 아래 그래프에 남기는 시간 (이 화면을 연 뒤부터 쌓음)

function readSplit() {
  try {
    const n = Number(localStorage.getItem(SPLIT_KEY));
    return n >= 25 && n <= 75 ? n : 45;
  } catch {
    return 45;
  }
}

export default function BigDataDemo() {
  const claims = useOutletContext();
  const canWrite = hasRole(claims, 'SUPERVISOR');
  const agent = useDemoAgent();
  const [relax, setRelax] = useState(null);
  const loadRelax = () => get('/api/v1/admin/auth-relax').then(setRelax).catch(() => setRelax(null));
  useEffect(() => {
    loadRelax();
    const t = setInterval(loadRelax, 60_000);
    return () => clearInterval(t);
  }, []);
  // 자동 촬영(loadtest/tools/demo-video.mjs)이 주소로 넘기는 값: ?video=1&run=&users=&spread=&tag=&from=&to=
  const [params] = useSearchParams();
  const video = params.get('video') === '1';
  const init = {
    runId: params.get('run'),
    users: Number(params.get('users')) || null,
    spread: params.get('spread') != null ? Number(params.get('spread')) : null,
    human: params.get('human') != null ? Number(params.get('human')) : null, // 사람 역할 비율 %
    tag: params.get('tag'),
    from: /^\d{1,10}$/.test(params.get('from') || '') ? params.get('from') : null, // k6 구간 (기본 서울 → 부산)
    to: /^\d{1,10}$/.test(params.get('to') || '') ? params.get('to') : null,
  };
  const lt = useLoadTest({ agent, relax, onRelaxChanged: loadRelax, init });
  const [panelOpen, setPanelOpenRaw] = useState(() => {
    try {
      return localStorage.getItem(FOLD_KEY) !== '0';
    } catch {
      return true;
    }
  });
  const setPanelOpen = (f) =>
    setPanelOpenRaw((o) => {
      const n = typeof f === 'function' ? f(o) : f;
      try {
        localStorage.setItem(FOLD_KEY, n ? '1' : '0');
      } catch {
        /* 저장 못 해도 동작 */
      }
      return n;
    });

  // 영상 모드 = 위·아래 화면만 전체 화면으로 (사이드 바·설정 칸 없이)
  // ?video=1: 자동 촬영용. 전체 화면 API(사용자 동작이 필요) 없이 위·아래 화면만 창을 꽉 채운다
  const stage = useRef(null);
  const [fsOn, setFull] = useState(false);
  const full = fsOn || video;
  useEffect(() => {
    const on = () => setFull(document.fullscreenElement === stage.current);
    document.addEventListener('fullscreenchange', on);
    return () => document.removeEventListener('fullscreenchange', on);
  }, []);
  const openSetup = () => {
    if (document.fullscreenElement) document.exitFullscreen?.();
    setPanelOpen(true);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  // 보기: 나눠 보기 · 예매 화면만 · 대시보드만 (영상: 예매를 크게 → 대시보드를 크게). 자동 촬영은 window.__bdView로 바꾼다
  const [view, setViewRaw] = useState('half'); // 기본: 좌우 반반 (팀 확정 12-02)
  const [winReset, setWinReset] = useState(0);
  const setView = (k) => {
    if (k === 'win' && view === 'win') setWinReset((n) => n + 1);
    setViewRaw(k);
  };
  useEffect(() => {
    if (!video) return undefined;
    window.__bdView = setViewRaw;
    return () => { delete window.__bdView; };
  }, [video]);
  const toggleFull = () =>
    document.fullscreenElement ? document.exitFullscreen?.() : stage.current?.requestFullscreen?.().catch(() => {});

  return (
    <div className="bd-page">
      <div className="head">
        <h1>빅데이터 시연</h1>
        <span className="mut" style={{ flex: 1 }}>실제 사용자 화면에서 직접 예매하면서 그 순간 서버로 몰리는 트래픽을 봐요 · 나눠 보기 / 한쪽만 크게 / 창 배치(옮기고 크기 조절)</span>
        <button type="button" className="btn ghost sm" onClick={toggleFull}>
          <Icon name="expand" /> 영상 모드 (전체 화면)
        </button>
      </div>

      <section className="panel bd-fold">
        <button type="button" className="bd-fold-head" onClick={() => setPanelOpen((o) => !o)} aria-expanded={panelOpen}>
          <span className={'bd-caret' + (panelOpen ? ' on' : '')} aria-hidden="true">▸</span>
          <b>접속 몰림 시험</b>
          <span className="mut">{lt.v.USERS}명 · {lt.v.SPREAD_SEC}초 안에 · 운행 {lt.runId || '—'}</span>
          <span style={{ flex: 1 }} />
          <span className={'st plain' + (agent.up ? ' go' : '')}>{agent.up ? '실행기 연결됨' : '이 PC에서 실행'}</span>
          {relax?.active && <span className="st plain sky">해제 중 · {relax.until?.replace('T', ' ').slice(11, 16)}까지</span>}
        </button>
        {panelOpen && <LoadTestPanel canWrite={canWrite} lt={lt} agent={agent} />}
      </section>

      <div ref={stage} className={'bd-stage' + (full ? ' full' : '') + (video ? ' video' : '')}>
        <Panes
          view={view}
          winReset={winReset}
          onDrag={() => setViewRaw('split')}
          top={<UserScreen bare={video} keepRatio={view === 'half'} switcher={view !== 'board' && <ViewSwitch view={view} setView={setView} />} />}
          bottom={<Board lt={lt} agent={agent} canWrite={canWrite} full={full} onFull={video ? null : toggleFull} onSetup={openSetup}
            switcher={view === 'board' && <ViewSwitch view={view} setView={setView} dark />} />}
        />
      </div>
    </div>
  );
}

// ------------------------------------------------------------ 위·아래 나누기

const VIEWS = [['half', '좌우 반반'], ['split', '위아래'], ['user', '예매 화면'], ['board', '대시보드'], ['win', '창 배치']];

/** 보기 바꾸기. 대시보드만 볼 땐 대시보드 머리에, 나머지는 예매 화면 머리에 붙는다. 창 배치에서 [창 배치]를 다시 누르면 처음 배치로 */
function ViewSwitch({ view, setView, dark }) {
  return (
    <div className={'bd-views' + (dark ? ' dark' : '')} role="group" aria-label="보기">
      {VIEWS.map(([k, t]) => (
        <button key={k} type="button" aria-pressed={view === k} onClick={() => setView(k)}
          title={k === 'win' ? '예매 화면·대시보드를 창처럼 옮기고 크기 조절 (머리를 끌기 · 오른쪽 아래 모서리로 크기). 다시 누르면 처음 배치' : undefined}>
          {t}
        </button>
      ))}
    </div>
  );
}

const WIN_KEY = 'jejari.bigdata.win';
const WIN_MIN = { w: 260, h: 150 };

function readWins() {
  try {
    const o = JSON.parse(localStorage.getItem(WIN_KEY) || 'null');
    return o?.user && o?.board ? o : null;
  } catch {
    return null;
  }
}

/** 처음 배치: 예매 화면은 왼쪽 크게, 대시보드는 오른쪽 빈 곳에 세로로 (숫자만 보임) */
function defaultWins(W, H) {
  const side = Math.round(Math.min(440, Math.max(300, W * 0.23)));
  return {
    user: { x: 0, y: 0, w: W - side - 8, h: H },
    board: { x: W - side, y: 0, w: side, h: H },
  };
}

function clampWin(r, W, H) {
  const w = Math.min(Math.max(WIN_MIN.w, r.w), W);
  const h = Math.min(Math.max(WIN_MIN.h, r.h), H);
  return { w, h, x: Math.min(Math.max(0, r.x), Math.max(0, W - w)), y: Math.min(Math.max(0, r.y), Math.max(0, H - h)) };
}

/**
 * 예매 화면(top)과 대시보드(bottom) 배치. 같은 두 칸을 스타일만 바꿔 쓴다 (예매 화면 iframe이 다시 열리지 않게).
 * split: 위·아래 (가운데 막대로 비율) · user / board: 한쪽만 크게 · win: 두 창을 끌어 옮기고 크기 조절
 */
function Panes({ top, bottom, view = 'split', onDrag, winReset = 0 }) {
  const box = useRef(null);
  const [pct, setPct] = useState(readSplit);
  const [drag, setDrag] = useState(false);
  const win = view === 'win';
  const [wins, setWins] = useState(readWins);
  const [front, setFront] = useState('board');
  const [size, setSize] = useState({ w: 0, h: 0 });

  useEffect(() => {
    const ro = new ResizeObserver(([e]) => setSize({ w: Math.round(e.contentRect.width), h: Math.round(e.contentRect.height) }));
    ro.observe(box.current);
    return () => ro.disconnect();
  }, []);
  // 창 배치: 저장된 배치가 없거나 [창 배치]를 다시 누르면 처음 배치
  const resetSeen = useRef(winReset);
  useEffect(() => {
    if (!win || !size.w) return;
    if (!wins || resetSeen.current !== winReset) {
      resetSeen.current = winReset;
      setWins(defaultWins(size.w, size.h));
    }
  }, [win, wins, size.w, size.h, winReset]);
  useEffect(() => {
    if (!wins || drag) return;
    try {
      localStorage.setItem(WIN_KEY, JSON.stringify(wins));
    } catch {
      /* 저장 못 해도 동작 */
    }
  }, [wins, drag]);

  // 막대 끌기 (나눠 보기)
  useEffect(() => {
    if (drag !== 'bar') return undefined;
    const move = (e) => {
      const r = box.current.getBoundingClientRect();
      setPct(Math.min(75, Math.max(25, ((e.clientY - r.top) / r.height) * 100)));
    };
    const up = () => setDrag(false);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
  }, [drag]);
  useEffect(() => {
    if (drag) return;
    try {
      localStorage.setItem(SPLIT_KEY, String(Math.round(pct)));
    } catch {
      /* 저장 못 해도 동작 */
    }
  }, [drag, pct]);

  // 창 옮기기·크기 (창 배치)
  const gesture = (which, kind, e) => {
    if (!wins) return;
    if (kind === 'move') {
      if (!e.target.closest('.bd-user-bar, .bd-board-head') || e.target.closest('button, a, input, select, textarea')) return;
    }
    e.preventDefault();
    setFront(which);
    const start = { x: e.clientX, y: e.clientY, r: wins[which] };
    const W = size.w;
    const H = size.h;
    setDrag('win');
    const move = (ev) => {
      const dx = ev.clientX - start.x;
      const dy = ev.clientY - start.y;
      const r = kind === 'move' ? { ...start.r, x: start.r.x + dx, y: start.r.y + dy } : { ...start.r, w: start.r.w + dx, h: start.r.h + dy };
      setWins((o) => ({ ...o, [which]: clampWin(r, W, H) }));
    };
    const up = () => {
      setDrag(false);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const key = (e) => {
    if (e.key === 'ArrowUp') setPct((p) => Math.max(25, p - 5));
    if (e.key === 'ArrowDown') setPct((p) => Math.min(75, p + 5));
  };
  // 한쪽만 볼 때는 다른 쪽을 0으로 접는다. 같은 칸 수라 부드럽게 넘어감
  const rows = view === 'user' ? '100fr 0px 0fr' : view === 'board' ? '0fr 0px 100fr' : `${pct}fr 10px ${100 - pct}fr`;
  const half = view === 'half'; // 좌: 예매 화면 · 우: 대시보드, 정확히 반반 (막대 없음)
  const hideTop = view === 'board';
  const hideBottom = view === 'user';
  const place = (which) => {
    if (!win || !wins) return undefined;
    const r = clampWin(wins[which], size.w || wins[which].w, size.h || wins[which].h);
    return { left: r.x, top: r.y, width: r.w, height: r.h, zIndex: front === which ? 3 : 2 };
  };

  return (
    <div ref={box} className={'bd-split' + (drag ? ' dragging' : '') + (view === 'user' || view === 'board' ? ' solo' : '') + (win ? ' win' : '') + (half ? ' half' : '')}
      style={win || half ? undefined : { gridTemplateRows: rows }}>
      <div className="bd-top" inert={hideTop} aria-hidden={hideTop || undefined} style={place('user')}
        onPointerDown={win ? (e) => { setFront('user'); gesture('user', 'move', e); } : undefined}>
        {top}
        {win && <i className="bd-resize" aria-hidden="true" onPointerDown={(e) => { e.stopPropagation(); gesture('user', 'size', e); }} />}
      </div>
      <div
        className="bd-bar"
        role="separator"
        aria-orientation="horizontal"
        aria-valuenow={Math.round(pct)}
        aria-valuemin={25}
        aria-valuemax={75}
        aria-label="위·아래 크기 (위아래 화살표)"
        tabIndex={view === 'split' ? 0 : -1}
        onKeyDown={key}
        onPointerDown={(e) => { e.preventDefault(); onDrag?.(); setDrag('bar'); }}
      />
      <div className="bd-bottom" inert={hideBottom} aria-hidden={hideBottom || undefined} style={place('board')}
        onPointerDown={win ? (e) => { setFront('board'); gesture('board', 'move', e); } : undefined}>
        {bottom}
        {win && <i className="bd-resize" aria-hidden="true" onPointerDown={(e) => { e.stopPropagation(); gesture('board', 'size', e); }} />}
      </div>
    </div>
  );
}

// 위 화면은 사이트를 이 크기의 창으로 그린 뒤 칸에 맞게 줄인다 (칸 높이가 낮아도 페이지 한 화면이 다 보이게)
const VIEW_W = 1440;
const VIEW_H = 900;

// 칸이 900보다 크면(예매 화면만 볼 때) 조금 키워 영상에서 글자가 잘 보이게 (최대 1.2배)
const MAX_UP = 1.2;

// 좌우 반반: 사이트를 1280×800 화면으로 그려 비율 그대로 줄이고, 남는 높이는 위아래 가운데 정렬
const HALF_W = 1280;
const HALF_H = 800;

function UserScreen({ switcher, keepRatio, bare }) {
  const frame = useRef(null);
  const box = useRef(null);
  const [n, setN] = useState(0);
  const [fit, setFit] = useState(true);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const ro = new ResizeObserver(([e]) => setSize({ w: Math.round(e.contentRect.width), h: Math.round(e.contentRect.height) }));
    ro.observe(box.current);
    return () => ro.disconnect();
  }, []);
  // 맞춤: 높이 900을 칸에 맞추고, 폭은 칸 폭까지 (최대 1600). 칸이 충분히 크면 줄이지 않는다
  const lw = keepRatio ? HALF_W : VIEW_W;
  const lh = keepRatio ? HALF_H : VIEW_H;
  const scale = fit && size.h ? Math.min(MAX_UP, size.h / lh, size.w / lw) : 1;
  const vw = keepRatio && fit ? lw : fit && size.w ? Math.min(Math.max(lw, size.w / scale), 1600) : size.w;
  const vh = keepRatio && fit ? lh : fit && size.h ? size.h / scale : size.h;
  const home = () => {
    try {
      frame.current.contentWindow.location.assign('/');
    } catch {
      setN((x) => x + 1);
    }
  };
  return (
    <div className="bd-user">
      {/* 영상 모드(?video=1)에서는 위 흰 줄(보기·맞춤·처음으로·새로고침)을 숨겨 사이트 화면만 보이게 */}
      {!bare && <div className="bd-user-bar">
        <span className="bd-dot" aria-hidden="true" />
        <b>실제 사용자 화면</b>
        {!keepRatio && <span className="mut">{window.location.host}</span>}
        <span style={{ flex: 1 }} />
        {switcher}
        <button type="button" className="btn ghost sm" onClick={() => setFit((f) => !f)} aria-pressed={!fit}
          title="맞춤: 페이지 한 화면을 줄여서 다 보여 줌 · 실제 크기: 줄이지 않음">
          {fit ? `맞춤 ${Math.round(scale * 100)}%` : '실제 크기'}
        </button>
        <button type="button" className="btn ghost sm" onClick={home}>처음으로</button>
        <button type="button" className="btn ghost sm" onClick={() => setN((x) => x + 1)}><Icon name="refresh" /> 새로고침</button>
      </div>}
      <div ref={box} className="bd-user-view">
        {size.w > 0 && (
          // 줄인 뒤 크기의 틀 안에 iframe을 왼쪽 위 기준으로 줄여 넣는다 (틀이 가운데 정렬됨)
          <div className="bd-user-frame" style={{ width: Math.round(vw * scale), height: Math.round(vh * scale) }}>
            <iframe key={n} ref={frame} src="/" title="실제 사용자 화면"
              style={{ width: vw, height: vh, transform: scale !== 1 ? `scale(${scale})` : undefined }} />
          </div>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------ 아래: 관제 대시보드

const fmt = (v, d = 1) =>
  v == null || Number.isNaN(v) ? '—' : Math.abs(v) >= 100 ? Math.round(v).toLocaleString() : Math.abs(v) >= 10 ? v.toFixed(0) : v.toFixed(d);

/** 받은 "지금 값"을 이 화면을 연 뒤로 계속 쌓는다 (서버 그래프는 15초 간격이라 시연에는 거칠어서) */
function useHistory(now, pipeline) {
  const [h, setH] = useState([]);
  useEffect(() => {
    if (!now) return;
    const t = Date.now();
    setH((o) => [
      ...o.filter((p) => t - p.t < KEEP_SEC * 1000),
      {
        t,
        rps: now.rps,
        waiting: now.queueWaiting,
        p95: now.p95Ms,
        logs: pipeline?.storedPerSec ?? pipeline?.behaviorPerSec ?? null,
        resv: (now.reservePerSec ?? 0) + (now.payPerSec ?? 0),
      },
    ]);
  }, [now, pipeline]);
  return h;
}

function Board({ lt, agent, canWrite, full, onFull, onSetup, switcher }) {
  const view = usePolling(() => get('/api/v1/admin/traffic?range=30m'), 3_000, []);
  const flow = usePolling(() => get('/api/v1/admin/traffic/flow'), 2_000, []);
  const seats = usePolling(() => (lt.runId ? get(`/api/v1/admin/dashboard/runs/${lt.runId}`) : Promise.resolve(null)), 3_000, [lt.runId]);
  const v = view.data?.available ? view.data : null;
  const n = v?.now;
  const p = v?.pipeline;
  const hist = useHistory(n, p);
  const peak = (k) => hist.reduce((m, x) => (x[k] != null && x[k] > m ? x[k] : m), 0);
  const job = agent.job;

  // 창이 좁으면 세로로 숫자만, 낮으면 가로로 숫자만 (예매 화면 옆 빈 곳에 두기)
  const root = useRef(null);
  const [bs, setBs] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const ro = new ResizeObserver(([e]) => setBs({ w: Math.round(e.contentRect.width), h: Math.round(e.contentRect.height) }));
    ro.observe(root.current);
    return () => ro.disconnect();
  }, []);
  const compact = bs.w && bs.w < 640 ? 'v' : bs.h && bs.h < 330 ? 'h' : null;
  const narrow = !compact && bs.w && bs.w < 1250; // 좌우 반반: 숫자 3열 · 흐름도 · 그래프 4개 한 줄 · 카드 3개 한 줄

  const err = n?.errorPct;
  const errLv = err == null ? 'idle' : err >= 5 ? 'crit' : err >= 1 ? 'warn' : 'ok';
  const lost = (p?.dropped5m ?? 0) + (p?.failed5m ?? 0);

  return (
    <div ref={root} className={'bd-board' + (compact ? ` compact compact-${compact}` : '') + (narrow ? ' narrow' : '') + (narrow && bs.w < 900 ? ' tight' : '')}>
      <div className="bd-board-head">
        <span className="bd-live" aria-hidden="true" />
        <b>{compact ? '실시간 관제' : '실시간 빅데이터 관제'}</b>
        {!compact && <span className="bd-sub">{n ? `앱 ${n.instancesUp}/${n.instancesTotal}대 · 3초마다` : view.error ? '지표를 못 읽음' : '읽는 중…'}</span>}
        <span style={{ flex: 1 }} />
        {switcher}
        <span className="bd-job" aria-live="polite">k6 · {agent.up ? jobText(job) : '대기 중'}</span>
        {agent.running ? (
          <button type="button" className="bd-btn ghost" onClick={lt.stop}>멈춤</button>
        ) : (
          // 실행기가 꺼져 있거나 권한이 없어도 버튼은 보인다 (발표 현장 화면이 영상과 같게). 누르면 실행 대신 설정 칸을 연다
          <button type="button" className="bd-btn" onClick={canWrite && agent.up ? lt.launch : onSetup} disabled={!lt.runId || !lt.tagOk}
            title={canWrite && agent.up ? `${lt.v.USERS}명 · ${lt.v.SPREAD_SEC}초 안에 · 운행 ${lt.runId}` : '이 PC 실행기를 켜면 바로 시작돼요 (설정 칸 열기)'}>
            ▶ 몰림 시작 {lt.v.USERS}명
          </button>
        )}
        {onFull && !compact && <button type="button" className="bd-btn ghost" onClick={onFull}>{full ? '전체 화면 나가기' : '전체 화면'}</button>}
      </div>

      <div className="bd-kpis">
        <Kpi label="초당 요청" value={fmt(n?.rps)} unit="건/초" sub={`이 화면 최고 ${fmt(peak('rps'))}`} hero />
        <Kpi label="대기열에서 기다리는 사람" value={fmt(n?.queueWaiting, 0)} unit="명" sub={`입장 중 ${fmt(n?.queueActive, 0)}명 · 최고 ${fmt(peak('waiting'), 0)}`} />
        <Kpi label="응답 p95" value={fmt(n?.p95Ms, 0)} unit="ms" sub={`p50 ${fmt(n?.p50Ms, 0)}ms`} />
        <Kpi label="초당 예약·결제" value={fmt((n?.reservePerSec ?? 0) + (n?.payPerSec ?? 0))} unit="건/초" sub={`예약 ${fmt(n?.reservePerSec)} · 결제 ${fmt(n?.payPerSec)}`} />
        <Kpi label="서버 오류 (5xx)" value={fmt(err, 2)} unit="%" lv={errLv}
          sub={errLv === 'ok' ? '정상 — 몰려도 오류 없이 받음' : errLv === 'idle' ? '—' : errLv === 'warn' ? '주의' : '위험'} />
        <Kpi label="행동 로그 적재" value={fmt(p?.storedPerSec ?? p?.behaviorPerSec)} unit="건/초"
          sub={p ? `최근 5분 ${fmt(p.stored5m, 0)}건 · 놓침 ${fmt(lost, 0)}건` : '—'} lv={p ? (lost > 0 ? 'warn' : 'ok') : 'idle'} />
        {compact && (
          <>
            <Kpi label="몰려드는 사람 (k6)" value={fmt(agent.up && job?.running ? job.progress?.active ?? 0 : 0, 0)} unit="명"
              sub={agent.up && job ? jobText(job) : '대기 중'} />
            <Kpi label={`좌석 · 운행 ${lt.runId || '—'}`} value={fmt(seats.data?.seats?.sold, 0)} unit={`/ ${fmt(seats.data?.seats?.total, 0)}석 판매`}
              sub={seats.data?.seats ? `결제 중 ${fmt(seats.data.seats.held, 0)} · 남음 ${fmt(seats.data.seats.remaining, 0)}` : '—'} />
          </>
        )}
      </div>

      {!compact && <div className="bd-mid">
        <div className="bd-flow">
          <FlowMap flow={flow.data} error={flow.error} stale={false} age={null} height={320} />
        </div>
        <div className="bd-charts">
          <MiniChart title="초당 요청" unit="건/초" k="rps" h={hist} />
          <MiniChart title="대기열 기다리는 사람" unit="명" k="waiting" h={hist} />
          <MiniChart title="응답 p95" unit="ms" k="p95" h={hist} />
          <MiniChart title="행동 로그 적재 (Kafka→MongoDB)" unit="건/초" k="logs" h={hist} />
        </div>
        <div className="bd-side">
          <Seats d={seats.data} runId={lt.runId} />
          <K6Card job={agent.up ? job : null} users={lt.v.USERS} />
          <div className="bd-card bd-proof">
            <div className="bd-card-t">이 서버 실측 (11-26)</div>
            <span>서버 안 k6 동시 <b>600명</b> · 초당 <b>554건</b> · p95 <b>0.61초</b> · 5xx <b>0%</b></span>
            <span>이 PC에서 <b>{VERIFIED.journey}명</b> 예매 <b>{VERIFIED.journey}/{VERIFIED.journey}</b> · 동시 <b>{VERIFIED.users}명</b> 오류 0%</span>
            <span>행동 로그 <b>65,109건</b> 보냄 = <b>65,109건</b> 쌓임 · 버림 0</span>
          </div>
        </div>
      </div>}

    </div>
  );
}

function Kpi({ label, value, unit, sub, lv, hero }) {
  return (
    <div className={'bd-kpi' + (hero ? ' hero' : '') + (lv ? ` lv-${lv}` : '')}>
      <span className="l">
        {lv && lv !== 'idle' && <i className="lvdot" aria-hidden="true" />}
        {label}
      </span>
      <span className="v">{value}<small>{unit}</small></span>
      <span className="s">{sub}</span>
    </div>
  );
}

function Seats({ d, runId }) {
  const s = d?.seats;
  const total = s?.total || 0;
  const w = (x) => (total ? `${(x / total) * 100}%` : '0%');
  return (
    <div className="bd-card">
      <div className="bd-card-t">좌석 · 운행 {runId || '—'}</div>
      {s ? (
        <>
          <div className="bd-seatbar" role="img" aria-label={`전체 ${total}석 중 판매 ${s.sold}, 선점 ${s.held}, 남음 ${s.remaining}`}>
            <i className="sold" style={{ width: w(s.sold) }} />
            <i className="held" style={{ width: w(s.held) }} />
          </div>
          <div className="bd-legend">
            <span><i className="sold" />판매 <b>{s.sold.toLocaleString()}</b></span>
            <span><i className="held" />결제 중 <b>{s.held.toLocaleString()}</b></span>
            <span><i className="left" />남음 <b>{s.remaining.toLocaleString()}</b></span>
            <span className="tot">/ {total.toLocaleString()}석</span>
          </div>
          {d.rates && <div className="bd-sub">최근 {d.windowSec}초 예약 {d.rates.reservations} · 결제 {d.rates.payments}</div>}
        </>
      ) : (
        <div className="bd-sub">운행을 고르면 좌석이 보여요</div>
      )}
    </div>
  );
}

function K6Card({ job, users }) {
  const pr = job?.step === 'run' ? job.progress : null;
  const vus = pr?.vus || job?.users || users;
  const donePct = pr && vus ? Math.min(100, (pr.done / vus) * 100) : 0;
  return (
    <div className="bd-card">
      <div className="bd-card-t">몰려드는 사람 (k6, 이 PC)</div>
      {pr ? (
        <>
          <div className="bd-big">{pr.active.toLocaleString()}<small>명 접속 중</small></div>
          <div className="bd-prog" role="progressbar" aria-valuenow={Math.round(donePct)} aria-valuemin={0} aria-valuemax={100} aria-label="예매를 끝낸 사람">
            <i style={{ width: `${donePct}%` }} />
          </div>
          <div className="bd-sub">예매 흐름을 끝낸 사람 {pr.done.toLocaleString()} / {vus.toLocaleString()}명 · {Math.round(pr.sec)}초</div>
        </>
      ) : (
        <div className="bd-sub">{job ? jobText(job) : `[몰림 시작]을 누르면 ${users}명이 몰려요`}</div>
      )}
    </div>
  );
}

/** 한 계열짜리 작은 그래프 (제목이 계열 이름). 마우스를 올리면 그 시각 값 */
function MiniChart({ title, unit, k, h }) {
  const box = useRef(null);
  const [wd, setWd] = useState(300);
  const [H, setH] = useState(72);
  const [hov, setHov] = useState(null);
  useEffect(() => {
    const ro = new ResizeObserver(([e]) => {
      setWd(Math.max(120, Math.round(e.contentRect.width)));
      setH(Math.max(60, Math.min(220, Math.round(e.contentRect.height))));
    });
    ro.observe(box.current);
    return () => ro.disconnect();
  }, []);
  const pts = h.filter((p) => p[k] != null);
  const last = pts.length ? pts[pts.length - 1][k] : null;
  const end = Date.now();
  const start = end - Math.max(60_000, pts.length ? end - pts[0].t : 0);
  const max = niceMax(Math.max(1, ...pts.map((p) => p[k])));
  const x = (t) => ((t - start) / (end - start)) * wd;
  const y = (val) => H - 2 - (val / max) * (H - 6);
  const line = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p[k]).toFixed(1)}`).join('');
  const area = pts.length > 1 ? `${line}L${x(pts[pts.length - 1].t).toFixed(1)},${H}L${x(pts[0].t).toFixed(1)},${H}Z` : '';

  const move = (e) => {
    if (!pts.length) return;
    const r = box.current.getBoundingClientRect();
    const t = start + ((e.clientX - r.left) / r.width) * (end - start);
    let best = pts[0];
    for (const p of pts) if (Math.abs(p.t - t) < Math.abs(best.t - t)) best = p;
    setHov(best);
  };

  return (
    <div className="bd-chart">
      <div className="bd-chart-t">
        <span>{title}</span>
        <b>{fmt(last)}<small>{unit}</small></b>
      </div>
      <div ref={box} className="bd-chart-plot" onPointerMove={move} onPointerLeave={() => setHov(null)}>
        <svg width={wd} height={H} role="img" aria-label={`${title} 최근 값 ${fmt(last)}${unit}, 최대 눈금 ${max}`}>
          <line x1="0" x2={wd} y1={y(max)} y2={y(max)} className="grid" />
          <line x1="0" x2={wd} y1={y(max / 2)} y2={y(max / 2)} className="grid" />
          <text x="2" y={y(max) + 10} className="ax">{max.toLocaleString()}</text>
          {area && <path d={area} className="area" />}
          {pts.length > 1 && <path d={line} className="ln" />}
          {pts.length > 0 && <circle cx={x(pts[pts.length - 1].t)} cy={y(last)} r="3.5" className="end" />}
          {hov && (
            <>
              <line x1={x(hov.t)} x2={x(hov.t)} y1="0" y2={H} className="cross" />
              <circle cx={x(hov.t)} cy={y(hov[k])} r="4" className="end" />
            </>
          )}
        </svg>
        {hov && (
          <div className="bd-tip" style={{ left: Math.min(wd - 110, Math.max(0, x(hov.t) + 8)) }}>
            {new Date(hov.t).toLocaleTimeString('ko-KR', { hour12: false })}<br />
            <b>{fmt(hov[k])}</b> {unit}
          </div>
        )}
        {!pts.length && <div className="bd-empty">값이 들어오면 그려요</div>}
      </div>
    </div>
  );
}

function niceMax(v) {
  const p = 10 ** Math.floor(Math.log10(v));
  const m = v / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
}

