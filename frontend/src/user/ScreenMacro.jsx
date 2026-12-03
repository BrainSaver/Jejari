import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { get as apiGet, logout, restoreDevice, tokenClaims } from '../api/client.js';
import { BLOCK_KIND, blockKind, cursor, cursorBlocked, hideMark, makeKit, removeCursor, sleep, Stopped } from './macro/kit.js';
import MacroIcon from './macro/MacroIcon.jsx';
import RiskLive from './macro/RiskLive.jsx';
import { ALL_ORDER, OTHERS, SCENARIO_BY_ID } from './macro/scenarios.js';

/**
 * 화면 매크로 — 이 탭 안에서 빨간 커서가 실제 화면을 눌러, 우리가 막는 방식 하나하나에 걸리는 모습을 보여 준다
 * (12-01 첫 판, 12-02 리메이크: 팀 확정 "매크로의 목적 = 막히는 모든 방식을 보여 주기").
 *
 * - 시나리오(macro/scenarios.js): 점수 규칙 8개(연타·같은 좌석·바로 취소·계정 돌려쓰기·일정 간격·직선 마우스·화면 없음·순간 단계)
 *   + 즉시 막힘 5개(사재기·느린 마우스=캡챠·카드 돌려쓰기·줄 안 서기·가입 공장). 하나씩 또는 "전부 차례로"
 * - 오른쪽 세로 패널(macro/RiskLive.jsx): 케이스를 여는 규칙 8개의 점수가 지금 매크로 계정에서 오르는 모습 (2초마다)
 * - 막힐 때: 화면 가운데 "막혔어요" 도장이 튀어나오고, 커서가 X로 바뀌며 빨간 물결, 패널이 흔들린다 (움직임 줄이기면 모션 없음)
 * - 시나리오마다 새 시험 계정·새 기기 → 끝나면(막힘·끝·멈춤·오류 모두) 산 표를 돌려주고, 원래 기기·처음 계정 로그인 화면으로
 */
export const SCREEN_MACRO_EVENT = 'jejari:screen-macro';
export { MACRO_PASSWORD } from './macro/kit.js';

/**
 * 지금 돌고 있는 엔진 (원래 계정·기기로 돌아가기까지 포함). 돌아가기 전에 다시 시작하면 새 실행이 앞 매크로 계정·기기를 "원래"로 적고
 * 원래 기기로 봇 짓을 했다 (12-02) → 앞 엔진이 끝날 때까지 기다렸다 시작
 */
let engineBusy = null;
let engineSeq = 0; // 실행마다 번호. 패널 상태에 붙여 앞 엔진의 늦은 로그가 다른 패널에 섞이지 않게
/** 매크로를 처음 누른 사람의 원래 계정 (매크로 계정·로그아웃 상태에서 다시 시작해도 끝나면 이 계정으로) */
let originalEmail = null;
const isMacroAccount = (email) => /^(macro|screen)[a-z0-9]+@loadtest\.example\.com$/.test(email || '');

export default function ScreenMacro() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  // 다음 화면으로 넘어가면 빨간 네모를 바로 지운다 (12-03: 앞 화면 자리에 남아 있었음)
  useEffect(() => {
    hideMark();
  }, [pathname]);
  const [run, setRun] = useState(null);
  const [stamp, setStamp] = useState(null); // 막힌 순간 화면 가운데 도장 {text, code, at}
  const ctl = useRef({ stop: false });

  useEffect(() => {
    const onStart = (e) => {
      if (run?.status === 'running') return;
      const o = e.detail;
      const begin = () => {
        ctl.current = { stop: false };
        const id = ++engineSeq;
        const list = o.kind === 'all' ? ALL_ORDER : [o.kind || 'instant'];
        setRun({ id, status: 'running', step: '준비', lines: o.note ? [o.note] : [], blocks: [], final: null, opts: o, seats: 0,
          list, results: [], sc: null, humans: o.humans ? { want: o.humans, done: false } : null });
        const patch = (p) => setRun((r) => (r && r.id === id ? { ...r, ...p(r) } : r));
        const p = engine(o, list, navigate, ctl.current, patch, (s) => setStamp(s && { ...s, at: Date.now() }));
        engineBusy = p.finally(() => {
          if (engineBusy === p) engineBusy = null;
        });
      };
      if (engineBusy) {
        const wait = '앞 실행이 원래 기기·계정으로 돌아가는 중이에요. 끝나면 바로 다시 시작해요';
        setRun((r) => (r
          ? { ...r, status: 'running', step: '다음 실행 대기', lines: [...r.lines, wait] }
          : { id: engineSeq, status: 'running', step: '다음 실행 대기', lines: [wait], blocks: [], final: null, opts: o, seats: 0, list: [], results: [], humans: null }));
        engineBusy.then(begin);
        return;
      }
      begin();
    };
    window.addEventListener(SCREEN_MACRO_EVENT, onStart);
    return () => window.removeEventListener(SCREEN_MACRO_EVENT, onStart);
  }, [run?.status, navigate]);

  // 도장은 2.8초 뒤 사라짐
  useEffect(() => {
    if (!stamp) return undefined;
    const t = setTimeout(() => setStamp(null), 2800);
    return () => clearTimeout(t);
  }, [stamp]);

  // 같이 예매하는 일반 사람: 실행기 상태를 3초마다 물어 끝나면 결과를 패널에
  const humansWatching = !!run?.humans && !run.humans.done;
  const runnerBase = run?.opts?.runner ?? '';
  useEffect(() => {
    if (!humansWatching) return undefined;
    let alive = true;
    const until = Date.now() + 35 * 60_000;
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
  const sc = run.sc ? SCENARIO_BY_ID[run.sc] : null;
  const stopAll = () => {
    ctl.current.stop = true;
    if (hu && !hu.done) {
      const t = run.opts.runnerToken;
      fetch(runnerBase + '/api/macro/stop', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: `Bearer ${t}` } : {}) }, body: '{}' })
        .catch(() => {});
    }
  };
  // [닫기]: 아직 사는 중인 일반 사람 무리도 멈춘다 (안 멈추면 실행기가 다음 시작을 "이미 돌고 있음"으로 거절)
  const close = () => {
    if (hu && !hu.done) stopAll();
    removeCursor();
    setRun(null);
  };
  const n = run.results.length + (done ? 0 : 1);
  const restoredTo = typeof run.restored === 'string' && run.restored !== 'out' ? run.restored : null;
  return (
    <>
      <RiskLive active={!done || !run.restored} target={sc?.rule || sc?.defense} account={run.account} codes={run.blocks.map((b) => b.code).filter(Boolean)} />
      {run.outro && (
        <div className="sm-intro outro" aria-hidden="true">
          <div className="sm-intro-in">
            <span className="sm-intro-ico"><MacroIcon name="shield" /></span>
            <b>그 밖에도 이런 매크로를 막아요</b>
            <ul className="sm-others">
              {OTHERS.map((id) => SCENARIO_BY_ID[id]).map((x) => (
                <li key={x.id}><span><MacroIcon name={x.icon} /> {x.title}</span>{x.expect}</li>
              ))}
            </ul>
          </div>
        </div>
      )}
      {/* 매크로마다 처음 몇 초: 이번 매크로가 무엇을 하고, 우리 방어 어디에 막히는지 (k6 영상처럼 화면 가운데 카드) */}
      {run.intro && sc && (
        <div className="sm-intro" key={`i${run.sc}`} aria-hidden="true">
          <div className="sm-intro-in">
            {run.list.length > 1 && <span className="sm-intro-n">{n} / {run.list.length}</span>}
            <span className="sm-intro-ico"><MacroIcon name={sc.icon} /></span>
            <b>{sc.title}</b>
            <p><span>이 매크로가 하는 일</span>{sc.what}</p>
            <p className="exp"><span>보여 주는 방어</span>{sc.expect}</p>
          </div>
        </div>
      )}
      {stamp && (
        <div className={'sm-stamp ' + stamp.kind} key={stamp.at} aria-hidden="true">
          <div className="sm-stamp-in">
            <span className="sm-stamp-ico"><MacroIcon name={stamp.kind === 'defense' ? 'stop' : stamp.kind === 'taken' ? 'taken' : 'alert'} /></span>
            <b>{stamp.kind === 'defense' ? '막혔어요' : stamp.kind === 'taken' ? '먼저 가져감' : '멈춤'}</b>
            <span className="sm-stamp-txt">{stamp.text}</span>
            {stamp.code && <code>{stamp.code}</code>}
          </div>
        </div>
      )}
      {/* 화면 아래 자막: 지금 무엇을 하는지 */}
      {!done && !run.intro && run.step && (
        <div className="sm-cap" aria-hidden="true">
          {sc && <span className="sm-cap-sc"><MacroIcon name={sc.icon} /> {sc.title}{run.list.length > 1 ? ` ${n}/${run.list.length}` : ''}</span>}
          <span className="sm-cap-txt">{run.step}</span>
        </div>
      )}
      {/* 실행 중에는 작은 멈추기만 */}
      {!done && (
        <div className="sm-pill">
          <span><MacroIcon name="bot" /> 화면 매크로 실행 중</span>
          <button type="button" onClick={stopAll}>멈추기</button>
        </div>
      )}
      {/* 끝나면 결과 카드 */}
      {done && (
        <div className={'sm-sum ' + run.status} role="dialog" aria-label="화면 매크로 결과">
          <div className="sm-sum-head">
            <b><MacroIcon name="bot" /> 화면 매크로 · {run.status === 'blocked' ? '막혔어요' : run.status === 'stopped' ? '멈춤' : run.status === 'error' ? '오류' : '끝'}</b>
            <button type="button" onClick={close}>닫기</button>
          </div>
          {run.final && <div className="sm-final">{run.status === 'blocked' && <MacroIcon name="stop" />}{run.final}</div>}
          {run.results.length > 0 && (
            <ul className="sm-results">
              {run.results.map((x) => (
                <li key={x.id} className={x.blocked ? 'ok' : 'no'} title={x.final}>
                  <MacroIcon name={SCENARIO_BY_ID[x.id]?.icon} /> {SCENARIO_BY_ID[x.id]?.title} <b>{x.blocked ? '막힘' : x.error ? '오류' : '안 막힘'}</b>
                </li>
              ))}
            </ul>
          )}
          {hu?.done && hu.got != null && <div className="sm-vs"><MacroIcon name="multi" /> 일반 사람 {hu.people}명 중 <b>{hu.got}명</b>이 표 · 매크로 {run.seats}석</div>}
          {run.memberId && (
            <a className="sm-replay" href={`/admin/cases?member=${encodeURIComponent(run.memberId)}`} target="_blank" rel="noopener"><MacroIcon name="all" /> 관리자 화면에서 이 매크로의 녹화 다시 보기</a>
          )}
          {run.restored
            ? <div className="sm-back"><MacroIcon name="back" /> 매크로 계정에서 나와 원래 기기로 돌아왔어요{restoredTo ? <> · <b>{restoredTo}</b>로 다시 로그인하세요</> : ''}</div>
            : <div className="sm-back wait">곧 원래 기기·계정으로 돌아가요…</div>}
        </div>
      )}
      {/* 화면 읽기 프로그램·시험 스크립트용 진행 기록 (화면에는 안 보임) */}
      <div className="sm-sr" role="status" aria-live="polite" data-status={run.status} data-restored={run.restored ? '1' : ''}>
        {run.final ? `${run.final}. ` : ''}{run.results.map((x) => `${SCENARIO_BY_ID[x.id]?.title} ${x.blocked ? '막힘' : '안 막힘'}`).join(', ')}
        {run.restored ? ' 원래 기기로 돌아왔어요.' : ''}
        <ol>{run.lines.slice(-3).map((l, i) => <li key={i}>{l}</li>)}</ol>
      </div>
    </>
  );
}

// ------------------------------------------------------------ 엔진

async function engine(o, list, navigate, ctl, patch, showStamp) {
  const blocks = [];
  const log = (line) => patch((r) => ({ lines: [...r.lines, `${new Date().toLocaleTimeString('ko-KR', { hour12: false })} ${line}`] }));
  const ui = {
    log,
    patch,
    step: (s) => {
      patch(() => ({ step: s }));
      log(s);
    },
    block: (text, kind, code) => {
      const k = kind || blockKind(text);
      const b = { text: text || '(안내 없음)', kind: k, code: code || null, at: Date.now() };
      blocks.push(b);
      patch((r) => ({ blocks: [...r.blocks, b] }));
      log(`막힘: ${BLOCK_KIND[k][1]}${code ? ` [${code}]` : ''}: ${b.text}`);
      showStamp({ text: b.text, code: b.code, kind: k });
      cursorBlocked();
    },
    blocks: () => blocks,
  };
  const back = { email: null, device: false, switched: false };
  let anyBlocked = false;
  try {
    cursor();
    // 끝나면 돌아갈 원래 계정: 매크로 계정이 남아 있거나 로그아웃 상태에서 다시 시작해도 처음 원래 계정으로
    const before = tokenClaims();
    const nowEmail = before?.role === 'MEMBER' ? await apiGet('/api/v1/me').then((me) => me?.email || null).catch(() => null) : null;
    if (nowEmail && !isMacroAccount(nowEmail)) originalEmail = nowEmail;
    back.email = originalEmail;
    back.device = true;
    back.switched = true;
    for (const id of list) {
      const sc = SCENARIO_BY_ID[id];
      if (!sc) continue;
      if (ctl.stop) throw new Stopped();
      patch(() => ({ sc: id, final: null, account: null, intro: true, step: '' }));
      log(`━━ ${sc.title}: ${sc.what}`);
      await sleep(3000); // 소개 카드를 잠깐 보여 준다
      patch(() => ({ intro: false }));
      const k = makeKit(o, ctl, ui, navigate);
      let res;
      try {
        res = await sc.run(k, ui);
      } catch (e) {
        if (e instanceof Stopped) {
          await k.refund();
          throw e;
        }
        res = { blocked: false, error: true, final: `오류: ${e.message}` };
        log(`오류: ${e.message}`);
      }
      await k.refund();
      anyBlocked ||= res.blocked;
      patch((r) => ({ final: res.final, results: [...r.results, { id, ...res }] }));
      if (list.length > 1 && id !== list[list.length - 1]) {
        await sleep(1500); // 결과를 잠깐 보여 주고 다음 시나리오
      }
    }
    if (list.length > 1) {
      // 마지막: 화면으로 안 보여 준 방어를 글로만 (연타·같은 좌석·일정 간격·순간이동 마우스·화면 없는 봇)
      patch(() => ({ outro: true, step: '' }));
      await sleep(6500);
      patch(() => ({ outro: false }));
      patch((r) => {
        const n = r.results.filter((x) => x.blocked).length;
        return { status: n ? 'blocked' : 'done', final: `${r.results.length}가지 매크로 중 ${n}가지가 막혔어요` };
      });
    } else {
      patch(() => ({ status: anyBlocked ? 'blocked' : 'done' }));
    }
    log('아래 [녹화 다시 보기]로 관리자 화면 케이스(A-06)에서 이 커서의 움직임을 재생할 수 있어요 (관리자 로그인)');
  } catch (e) {
    if (e instanceof Stopped) patch(() => ({ status: 'stopped', step: '멈춤' }));
    else {
      patch(() => ({ status: 'error', final: `오류: ${e.message}` }));
      log(`오류: ${e.message}`);
    }
  }
  await backToOriginal(back, navigate, ctl, patch, log);
}

/**
 * 끝나면 원래대로: 매크로 계정 로그아웃(서버 세션 폐기) → 원래 기기 ID(브라우저 저장값) → 원래 계정 이메일이 채워진 로그인 화면.
 * 리프레시 쿠키는 브라우저가 감춰 두는 값이라(httpOnly) 원래 로그인 상태를 되살릴 수 없어 비밀번호만 다시 넣는다
 */
async function backToOriginal(back, navigate, ctl, patch, log) {
  if (!back.switched && !back.device) return;
  const wait = ctl.stop ? 0 : 6000;
  if (wait) {
    log(`${wait / 1000}초 뒤 매크로 계정에서 나가 원래 기기·계정으로 돌아가요 (그동안 다시 실행을 누르면 돌아간 뒤 시작)`);
    await sleep(wait);
  }
  restoreDevice();
  removeCursor();
  navigate('/');
  await sleep(300);
  await logout().catch(() => {});
  await sleep(200);
  patch(() => ({ restored: back.email || 'out' }));
  log(back.email ? `원래 기기로 돌아왔어요. 원래 계정(${back.email})으로 다시 로그인하세요` : '매크로 계정에서 로그아웃하고 원래 기기로 돌아왔어요');
  navigate(back.email ? `/login?email=${encodeURIComponent(back.email)}&next=${encodeURIComponent('/')}` : '/');
}
