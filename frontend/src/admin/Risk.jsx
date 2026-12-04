import { useState } from 'react';
import { Link, useOutletContext } from 'react-router';
import { get } from '../api/client.js';
import { usePolling } from '../hooks/usePolling.js';
import { Who } from './AdminLayout.jsx';
import RequestLog from './RequestLog.jsx';
import { BY } from './ModelOpinion.jsx';
import { ErrorBox } from './ui.jsx';
import { CASE_STATUS, RULE, ko } from './labels.js';

/**
 * A-05 위험 사용자 (ADM-04). GET /api/v1/admin/risks?minScore=&status=&type=&q=&page=
 *
 * 검색(q): 회원 번호·휴대폰 번호·이메일·이름·카드 끝 4자리·대상 해시 앞부분. 회원으로 찾으면 그 회원에 묶인 명의·기기·결제수단이 나온다.
 * 검색하면 점수 필터를 '전체'로 바꾼다 (찾는 사람이 점수가 낮아 안 보이는 일이 없게)
 *
 * 백엔드가 보이게:
 *  - 점수는 1분 배치(RISK-04)가 risk_score에 쓴 값. 언제 계산했는지(calculatedAt)를 같이 보여 준다
 *  - 묶음 키(대상)는 CI·결제수단·기기의 HMAC 해시. 대표 계정의 이름·이메일·전화번호는 가리지 않고 보여 준다 (관리자 화면, 2026-12-01)
 *  - 근거 마커는 탐지 규칙을 한국어로 (labels.js RULE, 마우스를 올리면 규칙 코드). 빨강 = 케이스를 여는 규칙, 회색 = 점수에만 더하는 보조 규칙
 *  - 모델 의견(RISK-05): 대상에 묶인 계정 중 가장 높은 모델 점수. 보조 의견이라 필터·정렬은 규칙 점수로만.
 *    숨김 설정(jejari.model.show=false)·사용 중인 모델 없음이면 칸을 빼고 이유만 한 줄
 */
const TYPE = { CI: '명의', PAYMENT: '결제수단', DEVICE: '기기' };
const REVIEW = { NONE: ['', '검토 전'], PENDING: ['amber', '검토 중'], CONFIRMED: ['stop', '확정'], CLEARED: ['go', '해제'] };
const CASE = { OPEN: 'amber', REVIEWING: 'sky', CONFIRMED: 'stop', DISMISSED: 'go' };
// 위험 점수 등급 (서버 RiskGrade: 경고 risk.rule.warning_threshold 30 · 위험 risk.rule.case_threshold 80 — 케이스·결제 차단과 같은 기준)
const GRADE = { DANGER: ['stop', '위험'], WARNING: ['amber', '경고'], NORMAL: ['', '정상'] };

export default function Risk() {
  const claims = useOutletContext();
  const [f, setF] = useState({ minScore: '60', status: '', type: '', q: '' });
  const [typed, setTyped] = useState('');
  const [page, setPage] = useState(0);
  const q = new URLSearchParams({ page: String(page), size: '20' });
  if (f.minScore) q.set('minScore', f.minScore);
  if (f.status) q.set('status', f.status);
  if (f.type) q.set('type', f.type);
  if (f.q) q.set('q', f.q);
  const { data, error } = usePolling(() => get('/api/v1/admin/risks?' + q), 30_000, [q.toString()]);
  const set = (k) => (e) => {
    setPage(0);
    setF({ ...f, [k]: e.target.value });
  };
  const search = (e) => {
    e.preventDefault();
    const v = typed.trim().slice(0, 100);
    setPage(0);
    setF({ ...f, q: v, ...(v ? { minScore: '' } : {}) });
  };
  const clearSearch = () => {
    setTyped('');
    setPage(0);
    setF({ ...f, q: '' });
  };

  const model = data?.model;
  // 검색하면 같은 이용자(대표 계정)의 명의·기기·결제수단 줄을 모아 맨 왼쪽 '이용자' 칸 하나로 묶는다
  const grouped = !!f.q;
  const rows = grouped ? byAccount(data?.items || []) : (data?.items || []).map((r) => ({ r, span: 1, first: true }));
  const cols = (model?.shown ? 8 : 7) + (grouped ? 1 : 0);

  return (
    <>
      <div className="head">
        <h1>위험 사용자</h1>
        <span style={{ flex: 1 }} />
        <Who claims={claims} />
      </div>
      <div className="alert sky">
        점수는 서버가 1분마다 행동 기록과 예매 기록을 명의·결제수단·기기별로 모아 계산해요.
        이 화면은 30초마다 다시 읽어요.
      </div>
      <section className="panel">
        <form className="filters" onSubmit={search} role="search" style={{ marginBottom: 10 }}>
          <Field label="검색">
            <input type="search" value={typed} onChange={(e) => setTyped(e.target.value)} maxLength={100}
              placeholder="이메일 · 이름 · 전화번호" style={{ width: 'min(420px, 100%)' }} />
            <span className="hint">회원 번호 · 카드 끝 4자리로도 찾아요</span>
          </Field>
          <button type="submit" className="btn sm" style={{ alignSelf: 'flex-end' }}>찾기</button>
          {f.q && <button type="button" className="btn ghost sm" style={{ alignSelf: 'flex-end' }} onClick={clearSearch}>검색 지우기</button>}
        </form>
        <div className="filters">
          <Field label="점수">
            <select value={f.minScore} onChange={set('minScore')}>
              <option value="80">위험 (80 이상)</option><option value="60">60 이상</option><option value="30">경고 이상 (30 이상)</option><option value="">전체</option>
            </select>
          </Field>
          <Field label="검토 상태">
            <select value={f.status} onChange={set('status')}>
              <option value="">전체</option>
              {Object.entries(REVIEW).map(([k, [, l]]) => <option key={k} value={k}>{l}</option>)}
            </select>
          </Field>
          <Field label="대상">
            <select value={f.type} onChange={set('type')}>
              <option value="">전체</option>
              {Object.entries(TYPE).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
          </Field>
        </div>
      </section>
      <ErrorBox error={error} />
      <section className="panel">
        <h2>{data ? (grouped ? `${rows.filter((x) => x.first).length}명 · ${data.items.length}건` : `${data.items.length}건`) : '…'} <span className="mut" style={{ fontWeight: 500 }}>점수 높은 순{f.q ? ` · "${f.q}" 검색` : ''}</span></h2>
        {data && !data.items.length && page === 0 && f.q && (
          <p className="mut" style={{ fontSize: 14 }}>
            "{f.q}"(으)로 찾은 대상이 없어요. 점수가 아직 계산되지 않은 회원(새 행동 기록이 없거나 0점)은 목록에 없어요.
          </p>
        )}
        {data && !data.items.length && page === 0 && !f.q && (f.minScore || f.status || f.type) && (
          <p className="mut" style={{ fontSize: 14 }}>
            이 조건에 맞는 대상이 없어요.{f.minScore ? ` ${f.minScore}점 이상이 없으면 점수 필터를 낮춰 보세요.` : ' 필터를 바꿔 보세요.'}
          </p>
        )}
        {model && !model.shown && <p className="faint" style={{ fontSize: 13 }}>모델 의견 칸 없음: {model.reason}</p>}
        <table>
          <thead>
            <tr>
              {grouped && <th>이용자</th>}
              <th>대상</th><th>점수</th><th>근거</th>
              {model?.shown && (
                <th title={`${model.modelVersion} · 문턱 ${model.threshold} 이상이면 봇 쪽 · 판정 참고용, 순번·제한에는 안 씀`}>모델 의견</th>
              )}
              <th className="n">연결 계정</th><th>검토</th><th>케이스</th><th>계산 시각</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ r, span, first }) => {
              const s = Number(r.finalScore);
              const [rc, rl] = REVIEW[r.reviewStatus] || ['', r.reviewStatus];
              const h = r.holder || {};
              return (
                <tr key={r.subjectType + r.subjectHash} className={grouped && first ? 'grp-first' : undefined}>
                  {grouped && first && (
                    <td rowSpan={span} className={'grp-user ' + (r.grade === 'DANGER' ? 'hi' : r.grade === 'WARNING' ? 'mid' : '')}>
                      <div className="nm">{h.name || '연결 계정 없음'}</div>
                      {h.memberId && <div className="id">회원 {h.memberId}</div>}
                      {h.email && <div className="ln">{h.email.split('@')[0]}<wbr />@{h.email.split('@').slice(1).join('@')}</div>}
                      {h.phone && <div className="ln num">{h.phone}</div>}
                    </td>
                  )}
                  <td className={grouped ? 'nw' : undefined}>
                    <b>{TYPE[r.subjectType] || r.subjectType} {grouped ? (h.cardLast4 || '') : who(r)}</b>
                    {!grouped && (h.email || h.phone) && (
                      <div className="mut" style={{ fontSize: 12.5 }}>{[h.email, h.phone].filter(Boolean).join(' · ')}</div>
                    )}
                  </td>
                  <td>
                    <span className={'score ' + (r.grade === 'DANGER' ? 'hi' : r.grade === 'WARNING' ? 'mid' : '')}>{Math.round(s)}</span>
                    {r.grade && r.grade !== 'NORMAL' && <span className={'st plain ' + GRADE[r.grade][0]} style={{ marginLeft: 4 }}>{GRADE[r.grade][1]}</span>}
                    <span className="meter"><i style={{ width: `${Math.min(100, s)}%`, background: r.grade === 'DANGER' ? 'var(--stop)' : 'var(--amber)' }} /></span>
                  </td>
                  <td>
                    <div className="marks">
                      {(r.markers || []).map((m) => <span key={m} className="st plain stop" title={m}>{ko(RULE, m)}</span>)}
                      {(r.signals || []).map((m) => <span key={m} className="st plain" title={`${m} · 보조 규칙 (점수만, 케이스는 안 엶)`}>{ko(RULE, m)}</span>)}
                    </div>
                  </td>
                  {model?.shown && <td><ModelCell m={r.model} linked={r.linkedAccounts} /></td>}
                  <td className="n">{r.linkedAccounts}</td>
                  <td><span className={'st ' + rc}>{rl}</span></td>
                  <td>
                    {r.latestCase ? (
                      <Link className="link" to={`/admin/cases/${r.latestCase.caseId}`}>
                        <span className="cid">C-{r.latestCase.caseId}</span> <span className={'st ' + (CASE[r.latestCase.status] || '')}>{ko(CASE_STATUS, r.latestCase.status)}</span>
                      </Link>
                    ) : <span className="faint">—</span>}
                  </td>
                  <td className="mut">{ago(r.calculatedAt)}</td>
                </tr>
              );
            })}
            {data && !data.items.length && <tr><td colSpan={cols} className="mut">이 조건의 위험 대상이 없어요.</td></tr>}
          </tbody>
        </table>
        {(page > 0 || data?.hasNext) && (
          <div className="row" style={{ marginTop: 12 }}>
            <button type="button" className="btn ghost sm" disabled={page === 0} onClick={() => setPage(page - 1)}>이전</button>
            <span className="mut">{page + 1}쪽</span>
            <button type="button" className="btn ghost sm" disabled={!data?.hasNext} onClick={() => setPage(page + 1)}>다음</button>
          </div>
        )}
      </section>
      <RequestLog filter={(r) => r.path.includes('/admin/risks')} rows={5} />
    </>
  );
}

/** 대상에 묶인 계정 중 가장 높은 모델 점수. 규칙 점수와 다르게 볼 때 눈에 띄게 (봇 쪽이면 빨강) */
function ModelCell({ m, linked }) {
  if (!m) return <span className="faint" title="연결 계정에 모델 점수가 아직 없어요">—</span>;
  const part = m.scoredAccounts < linked ? ` · ${m.scoredAccounts}/${linked}계정` : '';
  return (
    <span title={`가장 높게 본 모델: ${BY[m.by] || m.by || '—'}${part}`}>
      <span className={'st plain ' + (m.overThreshold ? 'stop' : 'go')}>
        {Math.round(m.score)} {m.overThreshold ? '봇 쪽' : '사람 쪽'}
      </span>
      {part && <span className="faint" style={{ fontSize: 12 }}>{part}</span>}
    </span>
  );
}

/**
 * 같은 대표 계정(holder.memberId)의 줄을 모은다. 서버가 점수 높은 순으로 주므로 이용자 순서는 그 이용자의 가장 높은 점수 순,
 * 이용자 안에서도 점수 높은 순. 계정을 모르는 대상(연결 계정 없음)은 혼자 한 묶음
 */
function byAccount(items) {
  const groups = new Map();
  for (const r of items) {
    const id = r.holder?.memberId;
    const key = id != null ? 'm' + id : r.subjectType + r.subjectHash;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  return [...groups.values()].flatMap((g) => g.map((r, i) => ({ r, span: g.length, first: i === 0 })));
}

function Field({ label, children }) {
  return <label className="field"><span className="lbl">{label}</span>{children}</label>;
}

const who = (r) => [r.holder?.name, r.holder?.cardLast4].filter(Boolean).join(' ');

export function ago(t) {
  if (!t) return '—';
  const m = Math.round((Date.now() - Date.parse(t)) / 60000);
  if (m < 1) return '방금';
  if (m < 60) return `${m}분 전`;
  if (m < 1440) return `${Math.floor(m / 60)}시간 전`;
  return `${Math.floor(m / 1440)}일 전`;
}
