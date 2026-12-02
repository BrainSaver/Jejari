import { useEffect, useMemo, useState } from 'react';
import { get, post } from '../api/client.js';
import { ConfirmButton, ErrorBox } from './ui.jsx';

/**
 * 공용 서버 접속 몰림 시험 (k6 시나리오 11: 로그인 → 조회 → 대기열 → 좌석 배치도 → 선점 → 결제). A-14 빅데이터 시연 화면 안.
 *
 * k6는 서버가 아니라 <b>관리자가 이 화면을 연 PC</b>에서 돈다 (서버에서 쏘면 앱과 CPU를 나눠 써 수치가 틀어지고,
 * 관리자 계정이 털리면 서버를 공격하는 버튼이 된다). 이 화면은
 *   1) 게이지로 인원·도착 시간·대기 한도를 정하고 (상한 = 이 PC에서 실측한 값)
 *   2) 이 PC의 인증 시도 제한을 임시 해제(POST /api/v1/admin/auth-relax)한 뒤
 *   3) 이 PC의 시연 실행기(loadtest/tools/demo-agent.js)가 켜져 있으면 버튼으로 바로 돌리고,
 *      꺼져 있으면 예전처럼 터미널에 붙여 넣을 명령(loadtest/tools/server_perf.sh)을 만든다.
 */

// 해제 한도의 상한 (AuthPolicy: 가입 1~5000, 로그인 1~10000)
const MAX_SIGNUP = 5000;
const MAX_LOGIN = 10000;

// 사람 수 상한 = 이 PC에서 공용 서버로 실측해 버틴 값 (docs/강동균/features/공용서버-부하시험-결과.md, 11-26).
//   200명/20초: 예매 끝까지 200/200 두 번 · 300명: 동시 300명 초당 327건 p95 0.22초 오류 0%
//   400명부터는 PC 네트워크가 새 연결을 막아(서버 5xx 0) 이 PC로는 못 만든다. 서버 자체 한계는 서버 안 측정 600명
export const VERIFIED = { users: 300, journey: 200 };
// HUMAN_PCT: 사람 역할 비율 (실제 사람 녹화를 재생하는 k6, 나머지는 봇). 이 PC에 loadtest/results/human-replays.jsonl이 있어야 함
const LIMITS = { USERS: [10, VERIFIED.users, 10], SPREAD_SEC: [0, 300, 5], MAX_WAIT_SEC: [10, 600, 10], HUMAN_PCT: [0, 100, 10] };

// 실제 명절 예매는 오픈 직후 몇 초 안에 좌석의 수십~수백 배가 몰린다.
// 우리 서버는 VM 한 대라 사람 수는 줄이고 "오픈 직후 한꺼번에"라는 모양을 맞춘다.
export const PRESETS = [
  { id: 'try', label: '연습', note: '흐름이 끝까지 도는지만 확인 (30명)', v: { USERS: 30, SPREAD_SEC: 20, MAX_WAIT_SEC: 120 } },
  { id: 'weekend', label: '주말 오전', note: '1분에 걸쳐 100명', v: { USERS: 100, SPREAD_SEC: 60, MAX_WAIT_SEC: 180 } },
  { id: 'holiday', label: '명절 오픈', note: '20초 안에 200명 — 11-26 실측 200/200 예매 성공 조건', v: { USERS: 200, SPREAD_SEC: 20, MAX_WAIT_SEC: 300 } },
  { id: 'peak', label: '명절 최대', note: '5초 안에 300명 — 이 PC에서 실측한 최대 (오류 0%)', v: { USERS: 300, SPREAD_SEC: 5, MAX_WAIT_SEC: 600 } },
];

const LABELS = {
  USERS: ['예매하려는 사람', '명'],
  SPREAD_SEC: ['도착을 흩뜨리는 시간 (0 = 한 순간에)', '초'],
  MAX_WAIT_SEC: ['대기열에서 최대 기다리는 시간', '초'],
  HUMAN_PCT: ['사람 역할 비율 (실제 사람 마우스 기록 재생 · 나머지는 봇)', '%'],
};
// 게이지 아래 눈금 (실측한 값)
const MARKS = { USERS: [[VERIFIED.journey, '200명 예매 200/200'], [VERIFIED.users, '300명 오류 0%']] };

const LOCAL_PAGE = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(window.location.hostname);
const seoulBusan = (r) => (r.origin?.includes('서울') && r.dest?.includes('부산') ? 1 : 0);

function todayTag() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  // 날짜만 (예: bd1201). 시각까지 넣으면 계정을 준비한 뒤 새로고침했을 때 태그가 바뀌어 준비한 계정을 못 찾는다
  return `bd${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

/**
 * 시험 설정 + 동작. 빅데이터 시연 화면이 들고 있어서, 설정 칸을 접어도 대시보드 쪽 [몰림 시작] 버튼이 같은 값을 쓴다.
 */
export function useLoadTest({ agent, relax, onRelaxChanged, init = {} }) {
  const [runs, setRuns] = useState(null);
  const [runId, setRunId] = useState('');
  // init: 주소로 받은 처음 값 (자동 촬영용). 범위 밖이면 무시
  const initV = { ...PRESETS[3].v, HUMAN_PCT: 0 };
  const inRange = (k, n) => Number.isInteger(n) && n >= LIMITS[k][0] && n <= LIMITS[k][1];
  if (inRange('USERS', init.users)) initV.USERS = init.users;
  if (inRange('SPREAD_SEC', init.spread)) initV.SPREAD_SEC = init.spread;
  if (inRange('HUMAN_PCT', init.human)) initV.HUMAN_PCT = init.human;
  const custom = initV.USERS !== PRESETS[3].v.USERS || initV.SPREAD_SEC !== PRESETS[3].v.SPREAD_SEC;
  const [v, setV] = useState(initV);
  const [preset, setPreset] = useState(custom ? '' : PRESETS[3].id);
  const [tag, setTag] = useState(() => (/^[a-z0-9]{1,12}$/.test(init.tag || '') ? init.tag : todayTag()));
  const [hours, setHours] = useState(3);
  const [made, setMade] = useState(null);
  const [error, setError] = useState(null);

  const loadRuns = () =>
    get('/api/v1/admin/runs?status=ON_SALE')
      .then((list) => {
        // 시나리오는 서울(3900023) → 부산(3900114)으로 예매한다. 그 구간 운행을 먼저, 남은 좌석 많은 순
        const open = list.filter((r) => r.totalSeats - r.soldSeats > 0)
          .sort((a, b) => (seoulBusan(b) - seoulBusan(a)) || ((b.totalSeats - b.soldSeats) - (a.totalSeats - a.soldSeats)));
        setRuns(open);
        const has = (id) => id && open.some((r) => String(r.runId) === String(id));
        setRunId((cur) => (has(cur) ? cur : has(init.runId) ? String(init.runId) : open.length ? String(open[0].runId) : ''));
      })
      .catch(setError);
  useEffect(() => {
    loadRuns();
  }, []);

  const run = runs?.find((r) => String(r.runId) === runId) || null;
  const left = run ? run.totalSeats - run.soldSeats : 0;
  const calc = useMemo(() => {
    const perSec = v.SPREAD_SEC > 0 ? v.USERS / v.SPREAD_SEC : v.USERS;
    return {
      perSec,
      ratio: left ? v.USERS / left : 0,
      // 계정 하나에 본인인증 + 가입 두 번을 센다 (SignupService). 로그인은 1분 창에 몰리는 만큼
      signupNeed: v.USERS * 2,
      loginNeed: v.SPREAD_SEC >= 60 ? Math.ceil((v.USERS * 60) / v.SPREAD_SEC) : v.USERS,
    };
  }, [v, left]);

  // 해제할 때 게이지에 맞춰 한도를 올린다 (지금 값보다 낮추지는 않음, 상한까지)
  const signupSet = Math.min(MAX_SIGNUP, Math.max(calc.signupNeed, relax?.signupPerHour ?? 0));
  const loginSet = Math.min(MAX_LOGIN, Math.max(calc.loginNeed, relax?.loginPerMin ?? 0));
  const tagOk = /^[a-z0-9]{1,12}$/.test(tag);
  const base = window.location.origin;
  const env = `BASE_URL=${base} USERS=${v.USERS} RUN_TAG=${tag}`;
  const cmds = [
    { t: '1. 계정 준비 (한 번만, 끊겨도 같은 명령으로 이어서)', c: `${env} loadtest/tools/server_perf.sh accounts` },
    { t: '2. 측정 (끝나면 표로 요약)', c: `${env} SPREAD_SEC=${v.SPREAD_SEC} loadtest/tools/server_perf.sh run ${runId} -e MAX_WAIT_SEC=${v.MAX_WAIT_SEC}${v.HUMAN_PCT ? ` -e HUMAN_PCT=${v.HUMAN_PCT}` : ''}` },
  ];

  const relaxNow = async () => {
    // 이 화면을 연 PC = k6를 돌릴 PC (ip: null = 서버가 본 내 주소). 공용 서버에서는 화면과 k6가 같은 공인 IP 하나.
    // 이 PC에서 띄운 개발 화면이면 화면(vite 프록시)은 ::1, k6는 127.0.0.1로 붙을 수 있어 둘 다 푼다 (macro.js와 같은 이유)
    const ips = LOCAL_PAGE ? [null, '127.0.0.1', '0:0:0:0:0:0:0:1'] : [null];
    for (const ip of ips) {
      await post('/api/v1/admin/auth-relax', {
        ip,
        hours: Number(hours),
        reason: `빅데이터 시연 k6 시나리오 11 ${v.USERS}명 운행 ${runId} 태그 ${tag}`,
        signupPerHour: signupSet,
        loginPerMin: loginSet,
      });
    }
    setMade({ at: new Date() });
    onRelaxChanged?.();
    // 서버는 인증 정책을 1초 캐시한다 (AuthPolicy). 바로 k6를 시작하면 첫 가입이 옛 한도로 429가 나서 기다렸다 시작 (12-01 로컬 확인)
    await new Promise((r) => setTimeout(r, 2000));
  };
  // 이미 이 값 이상으로 풀려 있으면 다시 풀지 않는다
  const relaxEnough = relax?.active && (relax.signupPerHour ?? 0) >= signupSet && (relax.loginPerMin ?? 0) >= loginSet;

  const guard = (fn) => async () => {
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e);
    }
  };

  return {
    runs, run, runId, left, v, preset, tag, tagOk, hours, made, error, calc, signupSet, loginSet, cmds,
    setError,
    setRunId: (id) => { setRunId(id); setMade(null); },
    setTag: (t) => { setTag(t.toLowerCase()); setMade(null); },
    setHours,
    pick: (p) => { setPreset(p.id); setV((o) => ({ ...p.v, HUMAN_PCT: o.HUMAN_PCT })); setMade(null); },
    change: (k, n) => { setPreset(''); setV((o) => ({ ...o, [k]: Number(n) })); setMade(null); },
    reloadRuns: loadRuns,
    relaxNow: guard(relaxNow),
    /** 해제 + 계정 준비 (실행기) */
    prepare: guard(async () => {
      await relaxNow();
      await agent.start({ step: 'accounts', users: v.USERS, tag });
    }),
    /** 몰림 시작 (실행기). 해제가 모자라면 먼저 해제 */
    launch: guard(async () => {
      if (!relaxEnough) await relaxNow();
      await agent.start({ step: 'run', users: v.USERS, tag, runId, spread: v.SPREAD_SEC, maxWait: v.MAX_WAIT_SEC, humanPct: v.HUMAN_PCT || 0, from: init.from || undefined, to: init.to || undefined });
    }),
    stop: guard(() => agent.stop()),
  };
}

/** 실행기 진행 상태 한 줄 (설정 칸과 대시보드 머리에서 같이 씀) */
export function jobText(job) {
  if (!job) return '대기 중';
  const sec = Math.round(((job.endedAt || Date.now()) - job.startedAt) / 1000);
  if (job.running) {
    const p = job.progress;
    return job.step === 'run' && p ? `${job.desc} · ${p.active}명 접속 중 · ${p.done}명 끝 · ${sec}초` : `${job.desc} · ${sec}초째`;
  }
  if (job.failed) return `${job.desc} · 실패: ${job.failed}`;
  return `${job.desc} · ${job.code === 0 ? '끝남' : `멈춤 (코드 ${job.code ?? '?'})`} · ${sec}초 걸림`;
}

export default function LoadTestPanel({ canWrite, lt, agent }) {
  const { v, run, left, calc, signupSet, loginSet, tagOk, hours, made, error, cmds, runId } = lt;
  const job = agent.job;
  const accountsOk = job?.step === 'accounts' && !job.running && job.code === 0;
  const copy = (text) => navigator.clipboard?.writeText(text).catch(() => {});

  return (
    <section className="panel" style={{ marginBottom: 0 }}>
      <p className="sub" style={{ marginTop: 0 }}>
        게이지로 인원을 정하고 버튼을 누르면 이 PC의 가입·로그인 제한을 잠시 풀고 k6가 공용 서버로 사람들을 보내요.
        사람 수 상한 <b>{LIMITS.USERS[1]}명</b>은 이 PC에서 실제로 재서 버틴 값이에요 (11-26, 오류 0%). <b>봇 대회 중에는 돌리지 마세요.</b>
      </p>
      <ErrorBox error={error} onClose={() => lt.setError(null)} />

      <div className="tabs" role="tablist" style={{ marginBottom: 8 }}>
        {PRESETS.map((p) => (
          <button key={p.id} type="button" className={lt.preset === p.id ? 'on' : ''} onClick={() => lt.pick(p)} title={p.note}>{p.label}</button>
        ))}
      </div>
      {lt.preset && <p className="mut" style={{ marginTop: 0 }}>{PRESETS.find((p) => p.id === lt.preset)?.note}</p>}

      {Object.keys(LIMITS).map((k) => {
        const [min, max, step] = LIMITS[k];
        return (
          <label key={k} className="field">
            <span className="lbl">{LABELS[k][0]} <b className="num">{v[k].toLocaleString()}</b>{LABELS[k][1]}</span>
            <input type="range" min={min} max={max} step={step} value={v[k]} onChange={(e) => lt.change(k, e.target.value)} aria-label={LABELS[k][0]} />
            {MARKS[k] && (
              <span className="bd-marks" aria-hidden="true">
                {MARKS[k].map(([at, t]) => (
                  <i key={at} style={{ left: `${((at - min) / (max - min)) * 100}%` }}>{t}</i>
                ))}
              </span>
            )}
          </label>
        );
      })}

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <label className="field" style={{ margin: 0, flex: 1, minWidth: 240 }}>
          <span className="lbl">운행 (판매 중, 남은 좌석 많은 순)</span>
          <select value={runId} onChange={(e) => lt.setRunId(e.target.value)}>
            {(lt.runs || []).map((r) => (
              <option key={r.runId} value={r.runId}>
                {r.runId} · {r.trainNo} · {r.departureAt?.replace('T', ' ').slice(0, 16)} {r.origin}→{r.dest} · 남은 {r.totalSeats - r.soldSeats}석
              </option>
            ))}
          </select>
        </label>
        <label className="field" style={{ margin: 0 }}>
          <span className="lbl">실행 태그 (같은 태그 = 같은 계정)</span>
          <input value={lt.tag} onChange={(e) => lt.setTag(e.target.value)} style={{ width: 140 }} />
        </label>
        <label className="field" style={{ margin: 0 }}>
          <span className="lbl">해제 시간</span>
          <select value={hours} onChange={(e) => lt.setHours(e.target.value)} style={{ width: 100 }}>
            {[1, 3, 6, 12].map((h) => <option key={h} value={h}>{h}시간</option>)}
          </select>
        </label>
      </div>

      <table style={{ marginTop: 8 }}>
        <tbody>
          <tr><td className="mut">초당 도착</td><td className="num">약 {Math.round(calc.perSec).toLocaleString()}명/초</td></tr>
          <tr><td className="mut">남은 좌석 대비</td><td className="num">{run ? `${calc.ratio.toFixed(1)}배 (남은 ${left}석)` : '운행을 고르세요'}</td></tr>
          <tr>
            <td className="mut">필요한 가입 한도</td>
            <td className="num">시간당 {calc.signupNeed.toLocaleString()} (계정 하나에 본인인증 + 가입) → 해제 때 {signupSet.toLocaleString()}로 맞춤</td>
          </tr>
          <tr>
            <td className="mut">필요한 로그인 한도</td>
            <td className="num">분당 {calc.loginNeed.toLocaleString()} → 해제 때 {loginSet.toLocaleString()}로 맞춤</td>
          </tr>
        </tbody>
      </table>
      {run && !seoulBusan(run) && <p className="mut"><span className="st plain amber">이 운행은 서울→부산이 아니에요</span> 시나리오가 서울→부산으로 예매해서 멈춰요. 서울→부산 운행을 고르세요.</p>}
      {run && calc.ratio > 1 && <p className="mut">좌석보다 사람이 많아 일부는 매진으로 끝나요 (명절과 같은 모양). 결과표의 "매진으로 끝남"은 실패가 아니에요.</p>}
      {!tagOk && <p className="mut">실행 태그는 영문 소문자·숫자 12자 이내예요.</p>}

      {!canWrite ? (
        <p className="mut">해제·실행은 총괄 관리자만 할 수 있어요.</p>
      ) : agent.up ? (
        <div className="bd-agent">
          <div className="bd-agent-head">
            <span className="st plain go">이 PC 실행기 연결됨</span>
            <span className="mut" style={{ flex: 1 }}>{jobText(job)}</span>
            <button type="button" className="btn ghost sm" onClick={agent.quit} disabled={agent.running}>실행기 끄기</button>
          </div>
          {!agent.bash && <div className="alert amber">Git Bash를 찾지 못했어요. Git for Windows를 설치하거나 실행기를 DEMO_BASH=bash.exe 경로로 켜세요.</div>}
          {agent.version >= 2 && agent.k6 === 'docker-off' && <div className="alert amber">이 PC에 k6가 없고 Docker Desktop은 꺼져 있어요. Docker Desktop을 켜거나 k6를 설치하세요 (<code>winget install k6 --source winget</code>).</div>}
          {agent.version >= 2 && agent.k6 === null && <div className="alert amber">이 PC에 k6도 Docker도 없어요. k6를 설치하세요 (<code>winget install k6 --source winget</code>, Mac은 <code>brew install k6</code>). 설치 뒤 30초 안에 저절로 잡혀요.</div>}
          {agent.version === 1 && <div className="alert amber">실행기가 옛 버전이에요. <code>git pull</code> 뒤 [실행기 끄기] → 다시 켜세요.</div>}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <ConfirmButton className="btn" confirm={`한 번 더 누르면 이 PC를 ${hours}시간 해제하고 계정 ${v.USERS}개를 준비해요`}
              onConfirm={lt.prepare} disabled={agent.running || !tagOk}>
              1. 해제 + 계정 준비
            </ConfirmButton>
            <ConfirmButton className="btn" confirm={`한 번 더 누르면 ${v.USERS}명이 ${v.SPREAD_SEC}초 안에 몰려요`}
              onConfirm={lt.launch} disabled={agent.running || !runId || !tagOk}>
              2. 몰림 시작
            </ConfirmButton>
            {agent.running && <button type="button" className="btn ghost" onClick={lt.stop}>멈춤</button>}
          </div>
          <p className="mut" style={{ margin: '6px 0 0' }}>
            같은 태그·인원으로 계정을 한 번 준비하면 몰림은 여러 번 돌릴 수 있어요.
            {accountsOk && ' 계정 준비가 끝났어요 — 이제 아래 대시보드의 [몰림 시작]만 누르면 돼요.'}
          </p>
          {job && <AgentLog job={job} />}
        </div>
      ) : (
        <>
          <div className="alert sky" style={{ marginBottom: 8 }}>
            이 PC 실행기가 꺼져 있어요. 켜면 터미널 없이 버튼만으로 돌아가요 (누구 PC든 같음).
            <ol style={{ margin: '6px 0 0', paddingLeft: 18 }}>
              <li>처음 한 번: 이 저장소를 받고(<code>git pull</code>) Node, Git for Windows, k6(<code>winget install k6 --source winget</code>) 또는 Docker Desktop을 준비</li>
              <li>Windows는 <code>loadtest/tools/demo-agent.cmd</code> 더블클릭, Mac은 <code>sh loadtest/tools/demo-agent.sh</code></li>
              <li>브라우저가 "로컬 네트워크 기기 접근"을 물으면 <b>허용</b> — 몇 초 안에 여기가 "이 PC 실행기 연결됨"으로 바뀌어요</li>
            </ol>
            {agent.checked && <div style={{ marginTop: 6 }}>켜기 전에는 아래처럼 명령을 만들어 터미널에 붙여 넣는 방식만 돼요.</div>}
          </div>
          <ConfirmButton className="btn wide" confirm={`한 번 더 누르면 이 PC를 ${hours}시간 해제하고 명령을 만들어요`} onConfirm={lt.relaxNow}
            disabled={!runId || !tagOk}>
            해제 + 명령 만들기
          </ConfirmButton>
          {made && (
            <div style={{ marginTop: 12 }}>
              <div className="alert sky">이 PC를 해제했어요. 같은 PC 터미널에서 저장소 폴더로 이동한 뒤 아래 순서대로 붙여 넣으세요.</div>
              {cmds.map((x) => (
                <div key={x.t} style={{ marginBottom: 8 }}>
                  <div className="lbl">{x.t}</div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <code className="mono" style={{ flex: 1, padding: 8, overflowX: 'auto', whiteSpace: 'nowrap' }}>{x.c}</code>
                    <button type="button" className="btn ghost sm" onClick={() => copy(x.c)}>복사</button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}
      <p className="mut" style={{ marginBottom: 0 }}>
        끝나면 운영 설정의 "인증 제한 임시 해제"에서 <b>지금 끝내기</b>를 누르세요 (안 눌러도 {hours}시간 뒤 저절로 돌아가요).
        결제는 모두 같은 시험용 카드를 써요 — 운영 설정 payment.max_ci_per_card가 0(끔)인지 확인하세요.
      </p>
    </section>
  );
}

function AgentLog({ job }) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ marginTop: 8 }}>
      {job.summary?.length > 0 && (
        <table>
          <tbody>
            {job.summary.map(([k, val]) => <tr key={k}><td className="mut">{k}</td><td className="num">{val}</td></tr>)}
          </tbody>
        </table>
      )}
      <button type="button" className="btn ghost sm" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        {open ? '실행 기록 접기' : '실행 기록 보기'}
      </button>
      {open && <pre className="mono bd-log">{job.lines.join('\n') || '(아직 출력 없음)'}</pre>}
    </div>
  );
}
