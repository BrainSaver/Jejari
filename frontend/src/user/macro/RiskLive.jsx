import { useEffect, useRef, useState } from 'react';
import { get } from '../../api/client.js';
import { RULE_KO } from './scenarios.js';

/**
 * 오른쪽 세로 패널: 케이스를 여는 규칙 8개의 점수가 지금 매크로 계정에서 실시간으로 오르는 모습 (12-02 팀 확정, k6 대시보드처럼 세로로).
 *
 * GET /api/v1/me/risk-live (시험 계정만)를 2초마다. 서버가 배치와 같은 엔진으로 저장 없이 지금 값을 계산한다.
 * 규칙마다 막대 = 관측값 / 1단계 문턱, 점수가 붙으면(걸림) 빨갛게 터지고 "케이스" 표시. 지금 시나리오가 노리는 규칙은 테두리.
 * 매크로 계정에서 나가면(원래 계정으로 돌아감) 마지막 값을 그대로 둔다.
 */
export default function RiskLive({ active, target, account }) {
  const [data, setData] = useState(null);
  const [state, setState] = useState('wait'); // wait · ok · missing(서버에 아직 없음) · denied(매크로 계정 아님)
  const [pops, setPops] = useState({}); // 규칙 → 점수가 막 오른 시각 (터지는 모션)
  const prev = useRef({});

  // 패널이 떠 있는 동안 화면 내용을 왼쪽으로 비켜 준다 (오른쪽 버튼·로그인 칸을 가리지 않게)
  useEffect(() => {
    document.body.classList.add('rl-on');
    return () => document.body.classList.remove('rl-on');
  }, []);

  useEffect(() => {
    // 계정이 바뀌면(시나리오마다 새 계정) 0부터
    setData(null);
    prev.current = {};
    setPops({});
    setState('wait');
  }, [account]);

  useEffect(() => {
    if (!active || !account) return undefined;
    let alive = true;
    const tick = async () => {
      try {
        const d = await get('/api/v1/me/risk-live');
        if (!alive) return;
        const now = Date.now();
        const up = {};
        for (const r of d.rules) {
          const before = prev.current[r.rule] ?? 0;
          if (r.points > before) up[r.rule] = now;
          prev.current[r.rule] = r.points;
        }
        if (Object.keys(up).length) setPops((p) => ({ ...p, ...up }));
        setData(d);
        setState('ok');
      } catch (e) {
        if (!alive) return;
        if (e.status === 404 || e.code === 'NOT_FOUND') setState('missing');
        else if (e.status === 403 || e.code === 'ACCESS_DENIED') setState((s) => (s === 'ok' ? s : 'denied'));
        // 401(로그아웃 중)·일시 오류는 마지막 값을 그대로
      }
    };
    tick();
    const t = setInterval(tick, 2000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [active, account]);

  const score = data ? Number(data.score) : 0;
  const caseLine = data?.caseThreshold ?? 80;
  return (
    <aside className="rl-panel" aria-label="실시간 위험 규칙 점수">
      <header className="rl-head">
        <div className="rl-title">🛡 위험 점수 <span className="rl-sub">케이스를 여는 규칙 8개 · 실시간</span></div>
        <div className="rl-total">
          <b className={score >= caseLine ? 'hot' : ''}>{score.toFixed(0)}</b><span>/100</span>
          {data?.caseLikely && <span className="rl-case">{data.trigger === 'RISK_THRESHOLD' ? `점수 ${caseLine} 넘음` : '규칙 걸림'} · 결제 멈춤</span>}
        </div>
        <div className="rl-gauge" aria-hidden="true">
          <i style={{ width: `${Math.min(100, score)}%` }} />
          <em style={{ left: `${caseLine}%` }} />
        </div>
      </header>
      {state === 'missing' && <p className="rl-note">실시간 점수 API가 아직 이 서버에 없어요 (main 배포 뒤에 보여요). 매크로는 그대로 돌아요.</p>}
      {state === 'denied' && <p className="rl-note">매크로 시험 계정으로 로그인하면 보여요.</p>}
      <ol className="rl-rules">
        {(data?.rules || Object.keys(RULE_KO).map((rule) => ({ rule, observed: 0, threshold: 1, points: 0 }))).map((r, i) => {
          const hit = r.points > 0;
          const pct = Math.min(100, (r.observed / (r.threshold || 1)) * 100);
          const popped = pops[r.rule] && Date.now() - pops[r.rule] < 2500;
          const cls = ['rl-rule', hit && 'hit', target === r.rule && 'target', popped && 'pop'].filter(Boolean).join(' ');
          return (
            <li key={r.rule} className={cls}>
              <div className="rl-top">
                <span className="rl-no">{i + 1}</span>
                <b className="rl-name">{RULE_KO[r.rule]?.[0] || r.rule}</b>
                <span className="rl-pts" key={r.points}>{hit ? `+${r.points}` : '0'}</span>
              </div>
              <div className="rl-bar" aria-hidden="true"><i style={{ width: `${pct}%` }} /></div>
              <div className="rl-meta">
                <span>{fmt(r)}</span>
                {r.subject && r.observed > 0 && <span className="rl-subj">{SUBJECT[r.subject] || r.subject}</span>}
                {hit && <span className="rl-flag">케이스</span>}
                {target === r.rule && !hit && <span className="rl-aim">노리는 규칙</span>}
              </div>
            </li>
          );
        })}
      </ol>
      <div className="rl-extras">
        <div className="rl-ex-title">점수만 올리는 신호 <span>(케이스를 직접 열지 않음)</span></div>
        {data?.extras?.length
          ? <ul>{data.extras.map((e) => <li key={e.rule}>{EXTRA_KO[e.rule] || e.rule}<b>+{e.points}</b></li>)}</ul>
          : <p>아직 없음</p>}
      </div>
    </aside>
  );
}

const SUBJECT = { CI: '명의', DEVICE: '기기', PAYMENT: '카드' };
const EXTRA_KO = {
  LINKED_ACCOUNTS: '같은 명의·기기의 계정 여러 개', NO_SEARCH_ENTRY: '열차 조회 없이 대기열', DECLINED_CARDS: '1시간에 다른 카드 3장 거절',
  NEW_ACCOUNT: '가입 7일 미만', BULK_PURCHASE: '누적 구매 많음', HIGH_CANCEL_RATIO: '취소 비율 높음', LAST_MINUTE_CANCEL: '출발 3시간 안 취소',
};
const UNIT = { FAST_CLICK: '번', SAME_SEAT_RETRY: '번', CANCEL_AFTER_PAY: '번', MULTI_ACCOUNT_SYNC: '계정', REGULAR_INTERVAL: '간격', LINEAR_MOUSE: '번', HEADLESS_HOLD: '세션', INHUMAN_STEP: '번' };
function fmt(r) {
  const n = Math.round(r.observed);
  const base = `${n} / ${Math.round(r.threshold)}${UNIT[r.rule] || ''}`;
  if (r.rule === 'REGULAR_INTERVAL' && r.cv != null) return `${base} · 흔들림 ${(r.cv * 100).toFixed(1)}% (≤${(r.maxCv * 100).toFixed(0)}%면 기계)`;
  return base;
}
