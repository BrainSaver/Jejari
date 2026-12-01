import ModelOpinion from './ModelOpinion.jsx';
import ReplayPlayer from './ReplayPlayer.jsx';
import { Badge, Button, Card, Col, Descriptions, Empty, Input, Row, Segmented, Space, Spin, Table, Typography } from 'antd';
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useOutletContext, useParams, useSearchParams } from 'react-router';
import { get, post } from '../api/client.js';
import { Who } from './AdminLayout.jsx';
import RequestLog from './RequestLog.jsx';
import { ago } from './Risk.jsx';
import { ConfirmButton, ErrorBox } from './ui.jsx';
import { ApiError } from './ui-antd.jsx';
import { CASE_ACTION, CASE_STATUS, MEMBER_STATUS, RULE, SEVERITY, SUBJECT, TRIGGER, VERDICT, ko } from './labels.js';
import { hasRole } from './useAdminAuth.js';
import { seoulLocal } from '../lib/time.js';

/**
 * A-06 케이스 목록·상세 (ADM-05·06).
 *   GET  /api/v1/admin/cases?status=&page=           목록
 *   GET  /api/v1/admin/cases/{id}                    요약·마커·연결 계정·점수 이력·계정별 결제 상태(payment)
 *   GET  /api/v1/admin/cases/{id}/timeline           행동 로그(MongoDB) 타임라인, 의심 구간(inWindow)
 *   POST /api/v1/admin/cases/{id}/actions            판정·조치 (검토자 이상, 사유 5자 이상)
 *   POST /api/v1/admin/cases/{id}/unmask             가림 해제 API (화면에서는 2026-12-01부터 안 씀: 연결 계정 정보를 처음부터 보여 줌)
 *
 * 백엔드가 보이게: 마커는 규칙 코드 그대로, 의심 구간 밖 이벤트는 흐리게, 이벤트 사이 간격(intervalMs)을 그대로 적는다.
 * 조치는 한 트랜잭션(admin_action → 케이스 → risk_score → 회원 상태)이고 커밋 뒤 Redis 위험 캐시가 바로 바뀐다.
 */
const STATUS = { OPEN: 'amber', REVIEWING: 'sky', CONFIRMED: 'stop', DISMISSED: 'go' };
const VERDICTS = [['RESELLER', '되팔이'], ['MACRO', '매크로'], ['CANCEL_ABUSE', '취소 남용'], ['NORMAL', '오탐']];
const ACTIONS = { NORMAL: [['CLEAR', '해제 (점수 0, 제한 풀기)']], OTHER: [['CONFIRM', '확정만'], ['RESTRICT', '예매 제한'], ['BAN', '이용 정지']] };
const COLORS = ['var(--ink)', 'var(--stop)', 'var(--go)', '#1D4ED8', '#D97757', 'var(--amber-d)'];

// 상태 점 색 (Ant Design Badge). 글자도 같이 써서 색만으로 구분하지 않는다
const STATUS_TAG = { OPEN: 'warning', REVIEWING: 'processing', CONFIRMED: 'error', DISMISSED: 'success' };
const PAGE_SIZE = 10;

export function CaseList() {
  const navigate = useNavigate();
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(0);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [sel, setSel] = useState(null);
  const [q, setQ] = useState(''); // 이용자 검색 (그 회원이 묶인 케이스)
  // ?member=회원ID: 그 회원이 묶인 케이스의 녹화 재생으로 바로 (시연 화면 매크로가 끝난 뒤 패널의 [녹화 다시 보기])
  const [sp, setSp] = useSearchParams();
  const member = sp.get('member');
  const [lookup, setLookup] = useState(null); // null | 'finding' | 'none'
  const [tries, setTries] = useState(0);
  useEffect(() => {
    if (!member || !/^\d{1,18}$/.test(member)) return;
    setLookup('finding');
    get(`/api/v1/admin/cases?memberId=${member}&size=1`)
      .then((d) => (d.items[0] ? navigate(`/admin/cases/${d.items[0].caseId}#replay`, { replace: true }) : setLookup('none')))
      .catch((e) => (setLookup(null), setError(e)));
  }, [member, tries]);
  useEffect(() => {
    setData(null);
    get(`/api/v1/admin/cases?size=${PAGE_SIZE}&page=${page}` + (status ? `&status=${status}` : '') + (q ? `&q=${encodeURIComponent(q)}` : ''))
      .then((d) => {
        setData(d);
        setSel((cur) => cur ?? d.items[0]?.caseId ?? null);
      })
      .catch(setError);
  }, [status, page, q]);

  const columns = [
    { title: '케이스', dataIndex: 'caseId', width: 76, render: (id) => <Link to={`/admin/cases/${id}`} onClick={(e) => e.stopPropagation()}>C-{id}</Link> },
    { title: '대상', dataIndex: 'subjectHash', ellipsis: true, render: (h, c) => <span>{ko(SUBJECT, c.subjectType)} <span className="adm-mono" style={{ color: 'var(--faint)' }}>{h.slice(0, 4)}…</span></span> },
    { title: '발동', dataIndex: 'triggerType', width: 80, render: (t) => <span title={t}>{ko(TRIGGER, t)}</span> },
    { title: '열 때', dataIndex: 'scoreAtOpen', width: 56, align: 'right', render: (v) => <span className="adm-num">{Math.round(v)}</span> },
    { title: '지금', dataIndex: 'currentScore', width: 56, align: 'right', render: (v) => <span className="adm-num">{v != null ? Math.round(v) : '—'}</span> },
    {
      title: '상태',
      dataIndex: 'status',
      width: 128,
      render: (st, c) => (
        <Space size={4}>
          <Badge status={STATUS_TAG[st]} text={<span title={st}>{ko(CASE_STATUS, st)}</span>} />
          {c.verdict && <Typography.Text type="secondary" style={{ fontSize: 12 }}>{ko(VERDICT, c.verdict)}</Typography.Text>}
        </Space>
      ),
    },
    { title: '열린 시각', dataIndex: 'openedAt', width: 84, render: (t) => <Typography.Text type="secondary">{ago(t)}</Typography.Text> },
  ];
  const items = data?.items || [];
  const from = page * PAGE_SIZE + 1;

  return (
    <>
      {member && lookup && (
        <Card size="small" style={{ marginBottom: 12 }}>
          {lookup === 'finding' ? <span>회원 {member}의 케이스를 찾는 중…</span> : (
            <Space wrap>
              <span>회원 <b>{member}</b>이 묶인 케이스가 아직 없어요. 위험 점수 배치가 1분마다 돌아 케이스가 열리기까지 조금 걸려요.</span>
              <Button size="small" type="primary" onClick={() => setTries((t) => t + 1)}>다시 찾기</Button>
              <Button size="small" onClick={() => { setLookup(null); setSp({}); }}>전체 목록</Button>
            </Space>
          )}
        </Card>
      )}
      <div className="adm-title">
        <h1>의심 케이스</h1>
      </div>
      {error && <ApiError error={error} onClose={() => setError(null)} style={{ marginBottom: 16 }} />}
      {/* 좁은 화면에서는 오른쪽 칸이 아래로 내려간다. 한 줄 고정(wrap={false})이면 390px에서 왼쪽 목록 폭이 0이 돼 누를 수 없었다 (2026-11-30 E2E) */}
      <Row gutter={[16, 16]} style={{ alignItems: 'stretch' }}>
        <Col flex="1 1 420px" style={{ minWidth: 0 }}>
          <Card className="adm-work">
            {/* 이용자 검색: 회원 번호·휴대폰 번호(하이픈 있어도 됨)·이메일·이름 → 그 회원이 묶인 케이스 (서버 AdminMemberSearch) */}
            <div style={{ marginBottom: 12 }}>
              <Input.Search
                placeholder="이용자 검색: 이메일 · 이름 · 전화번호 · 회원 번호"
                allowClear
                enterButton="찾기"
                maxLength={100}
                style={{ maxWidth: 460 }}
                onSearch={(v) => { setQ(v.trim()); setPage(0); setSel(null); }}
              />
              {q && <Typography.Text type="secondary" style={{ display: 'block', marginTop: 4, fontSize: 12 }}>"{q}"(으)로 찾은 케이스</Typography.Text>}
            </div>
            <Segmented
              style={{ marginBottom: 12, alignSelf: 'flex-start' }}
              value={status}
              onChange={(v) => {
                setStatus(v);
                setPage(0);
                setSel(null);
              }}
              options={[{ label: '전체', value: '' }, ...Object.keys(STATUS_TAG).map((k) => ({ label: ko(CASE_STATUS, k), value: k }))]}
            />
            <Table
              className="adm-fixed"
              size="middle"
              rowKey="caseId"
              loading={!data && !error}
              columns={columns}
              dataSource={items}
              scroll={{ y: 440 }}
              pagination={false}
              rowClassName={(c) => (c.caseId === sel ? 'ant-table-row-selected' : '')}
              onRow={(c) => ({ onClick: () => setSel(c.caseId), onDoubleClick: () => navigate(`/admin/cases/${c.caseId}`) })}
              locale={{ emptyText: q ? `"${q}"(으)로 찾은 케이스가 없어요` : '이 상태의 케이스가 없어요' }}
            />
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8, marginTop: 12 }}>
              <Typography.Text type="secondary" className="adm-num">
                {items.length ? `${from}–${from + items.length - 1}번째` : ''} · {page + 1}쪽
              </Typography.Text>
              <Button size="small" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>이전</Button>
              <Button size="small" disabled={!data?.hasNext} onClick={() => setPage((p) => p + 1)}>다음</Button>
            </div>
          </Card>
        </Col>
        <Col flex="0 1 380px" style={{ minWidth: 0 }}>
          <CasePreview caseId={sel} />
        </Col>
      </Row>
    </>
  );
}

/** 점수 근거 (risk_score.reasons JSON: [{rule, observed, threshold, points, severity}]). JSON이 아니면 글자 그대로 */
function Reasons({ raw }) {
  if (!raw) return null;
  let list = null;
  try {
    list = JSON.parse(raw);
  } catch {
    /* 글자 그대로 */
  }
  if (!Array.isArray(list)) return <Typography.Paragraph type="secondary" style={{ fontSize: 13, marginTop: 12 }}>{raw}</Typography.Paragraph>;
  return (
    <>
      <Typography.Text type="secondary" style={{ display: 'block', fontSize: 13, marginTop: 12, marginBottom: 4 }}>점수 근거</Typography.Text>
      <Space direction="vertical" size={4} style={{ width: '100%', marginBottom: 8 }}>
        {list.map((r, i) => (
          <div key={i} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 13 }}>
            <span title={r.rule}>{ko(RULE, r.rule)}</span>
            <span style={{ color: 'var(--mut)' }}>
              {r.observed != null && <>관측 {r.observed}{r.threshold != null ? ` / 기준 ${r.threshold}` : ''} · </>}
              +{r.points}점
            </span>
          </div>
        ))}
      </Space>
    </>
  );
}

/** 목록 옆 요약: GET /api/v1/admin/cases/{id}의 사유·마커·연결 계정. 판정·조치는 상세 화면에서 */
function CasePreview({ caseId }) {
  const [d, setD] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    if (!caseId) return;
    setD(null);
    setError(null);
    get(`/api/v1/admin/cases/${caseId}`).then(setD).catch(setError);
  }, [caseId]);
  const s = d?.summary;
  return (
    <Card
      className="adm-work"
      title={caseId ? `C-${caseId}` : '케이스 요약'}
      extra={caseId && <Link to={`/admin/cases/${caseId}`}>자세히</Link>}
    >
      {!caseId ? (
        <Empty style={{ marginTop: 120 }} description="왼쪽 표에서 케이스를 고르세요" />
      ) : error ? (
        <ApiError error={error} />
      ) : !d ? (
        <Spin style={{ marginTop: 120 }} />
      ) : (
        <>
          <Descriptions
            size="small"
            column={1}
            items={[
              { key: 'st', label: '상태', children: <Space size={8}><Badge status={STATUS_TAG[s.status]} text={ko(CASE_STATUS, s.status)} />{s.verdict && <span>{ko(VERDICT, s.verdict)}</span>}</Space> },
              { key: 'sub', label: '대상', children: <span>{ko(SUBJECT, s.subjectType)} <span className="adm-mono">{s.subjectHash.slice(0, 8)}…</span></span> },
              { key: 'tr', label: '발동', children: <span>{ko(TRIGGER, s.triggerType)}{s.triggerDetail ? ` · ${s.triggerDetail}` : ''}</span> },
              { key: 'sc', label: '점수', children: <span className="adm-num">{Math.round(s.scoreAtOpen)} → {s.currentScore != null ? Math.round(s.currentScore) : '—'}</span> },
              { key: 'acc', label: '연결 계정', children: `${d.accounts.length}개` },
              { key: 'op', label: '열림', children: `${seoulLocal(s.openedAt)?.replace('T', ' ').slice(0, 16)}${s.closedAt ? ` · 닫힘 ${seoulLocal(s.closedAt).replace('T', ' ').slice(5, 16)}` : ''}` },
            ]}
          />
          <Reasons raw={d.reasons} />
          <Typography.Text type="secondary" style={{ display: 'block', fontSize: 13, marginTop: 8, marginBottom: 4 }}>의심 행동 {d.markers.length}개</Typography.Text>
          <div style={{ fontSize: 13 }}>
            {d.markers.slice(0, 12).map((m) => (
              <div key={m.markerId} title={m.ruleCode} style={{ padding: '2px 0' }}>
                {m.label || ko(RULE, m.ruleCode)}
                {m.severity && m.severity !== 'LOW' && (
                  <Typography.Text type={m.severity === 'HIGH' ? 'danger' : 'warning'} style={{ marginLeft: 8, fontSize: 12 }}>{ko(SEVERITY, m.severity)}</Typography.Text>
                )}
              </div>
            ))}
            {d.markers.length > 12 && <Typography.Text type="secondary">외 {d.markers.length - 12}개</Typography.Text>}
            {!d.markers.length && <Typography.Text type="secondary">없음</Typography.Text>}
          </div>
        </>
      )}
    </Card>
  );
}

/** 왜 이 계정이 묶였나 (case_session.link_reason, 케이스를 열 때 박아 둔 값) */
const LINK = { TRIGGER: '탐지된 세션', SAME_CI: '같은 명의', SAME_DEVICE: '같은 기기', SAME_PAYMENT: '같은 카드', SAME_IP: '같은 IP', AFTER_OPEN: '연 뒤 연결' };

export default function CaseDetail() {
  const claims = useOutletContext();
  const { caseId } = useParams();
  const [d, setD] = useState(null);
  const [tl, setTl] = useState(null);
  const [error, setError] = useState(null);
  const [range, setRange] = useState(null); // 타임라인을 실제로 물은 범위 (24시간보다 길어 잘랐으면 표시)
  const load = () => {
    get(`/api/v1/admin/cases/${caseId}`)
      .then((detail) => {
        setD(detail);
        // 서버는 타임라인을 한 번에 24시간까지만 준다. 의심 구간이 더 길면 끝에서 24시간으로 잘라 묻는다
        const DAY = 24 * 3600_000;
        const to = Date.parse(detail.windowTo) + 5 * 60_000;
        const from = Math.max(Date.parse(detail.windowFrom) - 5 * 60_000, to - DAY + 1000);
        const cut = Date.parse(detail.windowFrom) - 5 * 60_000 < from;
        setRange({ cut, from: new Date(from).toISOString(), to: new Date(to).toISOString() });
        return get(`/api/v1/admin/cases/${caseId}/timeline?from=${new Date(from).toISOString()}&to=${new Date(to).toISOString()}`);
      })
      .then(setTl)
      .catch(setError);
  };
  useEffect(load, [caseId]);

  const s = d?.summary;
  const color = useMemo(() => Object.fromEntries((d?.accounts || []).map((a, i) => [a.label, COLORS[i % COLORS.length]])), [d]);

  return (
    <>
      <div className="head">
        <h1>케이스 C-{caseId}</h1>
        <span className="crumb"><Link className="link" to="/admin/risk">위험 사용자</Link> / {s ? `${ko(SUBJECT, s.subjectType)} ${s.subjectHash.slice(0, 4)}…` : ''}</span>
        <span style={{ flex: 1 }} />
        <Who claims={claims} />
      </div>
      <ErrorBox error={error} onClose={() => setError(null)} />
      {s && (
        <div className="kpis k4">
          <div className={'kpi' + (Number(s.currentScore ?? s.scoreAtOpen) >= 80 ? ' alarm' : '')}>
            <div className="l">위험 점수</div>
            <div className="n">{Math.round(s.currentScore ?? s.scoreAtOpen)}</div>
            <div className="d">열 때 {Math.round(s.scoreAtOpen)} · {ko(SUBJECT, s.subjectType)} {s.subjectHash.slice(0, 6)}…</div>
            <span className="src">1분마다 계산</span>
          </div>
          <div className="kpi">
            <div className="l">같은 키로 묶인 계정</div>
            <div className="n">{d.accounts.length}</div>
            <div className="d">{d.accounts.map((a) => `${a.label} ${a.name}${LINK[a.linkReason] ? ` (${LINK[a.linkReason]})` : ''}`).join(' · ')}</div>
          </div>
          <div className="kpi">
            <div className="l">발동 규칙</div>
            <div className="n" style={{ fontSize: 18, padding: '8px 0' }}><span className="st stop">{ko(TRIGGER, s.triggerType)}</span></div>
            <div className="d">{s.triggerDetail || d.reasons || ''}</div>
          </div>
          <div className="kpi">
            <div className="l">상태</div>
            <div className="n" style={{ fontSize: 22, padding: '6px 0' }}><span className={'st ' + (STATUS[s.status] || '')} style={{ fontSize: 14 }}>{ko(CASE_STATUS, s.status)}</span></div>
            <div className="d">{ago(s.openedAt)} 열림{s.verdict ? ` · 판정 ${ko(VERDICT, s.verdict)}` : ''}</div>
          </div>
        </div>
      )}
      {d?.accounts?.some((a) => a.testEmail) && <TestLogins accounts={d.accounts} />}
      {d?.scoreHistory?.length > 1 && <ScoreChart points={d.scoreHistory} />}
      <div className="cols">
        <Timeline tl={tl} color={color} range={range} />
        {s && (
          <section className="panel">
            <ModelOpinion caseId={caseId} />
            <hr className="sep" />
            <PaymentStates caseId={caseId} accounts={d.accounts} payment={d.payment} />
            <Judge caseId={caseId} summary={s} claims={claims} onDone={load} />
            <hr className="sep" />
            <Accounts accounts={d.accounts} />
            {d.markers?.length > 0 && (
              <>
                <hr className="sep" />
                <h2 style={{ fontSize: 14 }}>의심 행동 {d.markers.length}개</h2>
                {d.markers.map((m) => (
                  <div key={m.markerId} className="row" style={{ fontSize: 13, padding: '4px 0', borderBottom: '1px solid var(--line2)' }}>
                    <span className={'st plain ' + (m.severity === 'HIGH' ? 'stop' : 'amber')} title={m.ruleCode}>{ko(RULE, m.ruleCode)}</span>
                    <span className="grow">{m.label}</span>
                    <span className="faint num">{time(m.at)}</span>
                  </div>
                ))}
              </>
            )}
          </section>
        )}
      </div>
      <ReplayPlayer caseId={caseId} markers={d?.markers} />
      <RequestLog filter={(r) => r.path.includes('/admin/cases')} rows={6} />
    </>
  );
}

function Timeline({ tl, color, range }) {
  const rows = useMemo(() => {
    if (!tl) return [];
    const marks = new Map();
    tl.markers.forEach((m) => marks.set(m.at, [...(marks.get(m.at) || []), m]));
    const out = [];
    let prev = null;
    for (const e of tl.events) {
      const t = Date.parse(e.ts);
      if (prev != null && t - prev > 30_000) out.push({ gap: gapText(t - prev), key: 'g' + e.ts });
      out.push({ e, marks: marks.get(e.ts) || [], key: e.ts + e.account + e.eventType });
      prev = t;
    }
    return out;
  }, [tl]);
  return (
    <section className="panel">
      <h2>
        <span className="grow">
          타임라인 <span className="mut" style={{ fontWeight: 500 }}>{tl ? `${time(tl.windowFrom)} ~ ${time(tl.windowTo)} 의심 구간 · ${tl.events.length}건` : ''}</span>
        </span>
        <a className="btn ghost sm" href="#replay">재생 ↓</a>
      </h2>
      <p className="sub">빨간 줄이 의심 구간 안, 흐린 줄은 앞뒤 맥락이에요. {tl?.truncated ? '많아서 앞부분만 보여요.' : ''}
        {range?.cut ? ` 의심 구간이 24시간보다 길어 마지막 24시간만 보여요 (서버 조회 한도).` : ''}</p>
      {tl && !tl.events.length && <p className="mut">이 기간 행동 로그가 없어요.</p>}
      <ol className="tl">
        {rows.map((r, idx) =>
          r.gap ? (
            <li key={r.key} className="gap">{r.gap} 뒤</li>
          ) : (
            <li key={r.key} className={(r.e.inWindow ? 'hl' : 'out')} style={{ '--i': Math.min(idx, 40) }}>
              <span className="mono">{time(r.e.ts, true)}</span>
              <span className="who-c" style={{ color: color[r.e.account] }}>{r.e.account}</span>
              <span className="grow">
                {r.e.eventType}{r.e.runId ? ` ${r.e.runId}` : ''}
                {r.e.responseStatus && r.e.responseStatus >= 400 ? <span className="faint"> · {r.e.responseStatus}</span> : null}
                {r.e.intervalMs != null && r.e.intervalMs < 1000 ? <span style={{ fontSize: 12, color: 'var(--stop)', fontWeight: 700 }}> · 앞 이벤트와 {r.e.intervalMs}ms</span> : null}
              </span>
              {r.marks.map((m) => <span key={m.markerId} className={'st plain ' + (m.severity === 'HIGH' ? 'stop' : 'amber')} title={m.ruleCode}>{ko(RULE, m.ruleCode)}</span>)}
            </li>
          ),
        )}
      </ol>
    </section>
  );
}

/**
 * 걸린 사람 처리 흐름 (길동현 11-30): 케이스가 열리면 연결 계정의 결제가 자동으로 멈추고, 하루 한 번 본인 확인으로 이어 결제.
 * 상태는 결제가 쓰는 판정(PaymentRiskGuard)과 같은 답이라, 여기서 "결제 가능"이면 실제로도 결제가 된다
 */
const PAY = {
  OPEN: ['go', '지금 결제 가능'],
  PASSED: ['go', '본인 확인 통과'],
  SELF_CHECK: ['amber', '본인 확인 필요'],
  ADMIN: ['stop', '판정 전까지 막힘'],
  OFF: ['', '결제 차단 꺼짐'],
  UNKNOWN: ['', '못 읽음'],
};

/** 멈춘 지 얼마나 (서버가 센 초). 1시간이 넘으면 진짜 사람이 오래 묶였을 수 있어 먼저 보도록 표시 */
const LONG_PAUSE_SEC = 3600;
function since(sec) {
  const m = Math.floor(sec / 60);
  if (m < 1) return '1분 미만';
  if (m < 60) return `${m}분`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h}시간 ${m % 60}분` : `${h}시간`;
}

function PaymentStates({ caseId, accounts, payment }) {
  if (!payment?.length) return null;
  const who = Object.fromEntries(accounts.map((a) => [a.memberId, a]));
  const id = Number(caseId);
  return (
    <>
      <h2 style={{ fontSize: 14 }}>결제 상태</h2>
      <p className="sub" style={{ margin: '-6px 0 8px' }}>결제 화면과 같은 판정이에요. 판정을 저장하면 이 케이스로 걸린 멈춤이 풀려요.</p>
      {payment.map((p) => {
        const [tone, text] = PAY[p.state] || ['', p.state];
        const a = who[p.memberId];
        const others = p.pausedCaseIds.filter((c) => c !== id);
        const detail = [
          p.paused && (p.pausedSince ? `자동 멈춤 ${since(p.pausedSec)}째` : '자동 멈춤 중'),
          p.state === 'PASSED' && `${Math.ceil(p.passLeftSec / 60)}분 안에 결제 가능`,
          p.state === 'SELF_CHECK' && '결제 화면에서 본인 확인하면 잡은 좌석 그대로 결제',
          p.state === 'ADMIN' && (p.selfCheckUsed >= p.selfCheckPerDay ? '오늘 본인 확인을 이미 씀' : '이용 제한·정지 계정이라 본인 확인 불가'),
          p.selfCheckPerDay > 0 && p.state !== 'OPEN' && p.state !== 'UNKNOWN' && `오늘 본인 확인 ${p.selfCheckUsed}/${p.selfCheckPerDay}`,
        ].filter(Boolean).join(' · ');
        return (
          <div key={p.memberId} style={{ fontSize: 13, padding: '5px 0', borderBottom: '1px solid var(--line2)' }}>
            <div className="row">
              <span className="grow">{a ? `${a.label} ${a.testEmail ? `🤖 ${a.testEmail}` : `${a.name} ${a.email}`}` : `회원 ${p.memberId}`}</span>
              <span className={'st plain ' + tone}>{text}</span>
            </div>
            {detail && <div className="faint" style={{ marginTop: 2 }}>{detail}</div>}
            {p.paused && p.pausedSec >= LONG_PAUSE_SEC && p.state !== 'PASSED' && (
              <div style={{ marginTop: 2 }}>
                <span className="st plain amber">1시간 넘게 멈춤</span> 진짜 사람일 수 있어요. 먼저 판정해 주세요
              </div>
            )}
            {others.length > 0 && (
              <div className="faint" style={{ marginTop: 2 }}>
                다른 케이스{' '}
                {others.map((c, i) => (
                  <span key={c}>{i > 0 && ', '}<Link className="link" to={`/admin/cases/${c}`}>C-{c}</Link></span>
                ))}
                도 열려 있어, 이 케이스를 판정해도 계속 멈춰요
              </div>
            )}
          </div>
        );
      })}
      <hr className="sep" />
    </>
  );
}

function Judge({ caseId, summary, claims, onDone }) {
  const can = hasRole(claims, 'REVIEWER');
  const closed = summary.status === 'CONFIRMED' || summary.status === 'DISMISSED';
  const [verdict, setVerdict] = useState('RESELLER');
  const [action, setAction] = useState('CONFIRM');
  const [memo, setMemo] = useState('');
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const options = verdict === 'NORMAL' ? ACTIONS.NORMAL : ACTIONS.OTHER;
  useEffect(() => setAction(options[0][0]), [verdict]);

  const save = async () => {
    setError(null);
    try {
      setResult(await post(`/api/v1/admin/cases/${caseId}/actions`, { verdict, action, memo }));
      onDone();
    } catch (e) {
      setError(e);
    }
  };

  return (
    <>
      <h2>판정과 조치</h2>
      {!can && <p className="sub">검토자 이상만 판정할 수 있어요. 지금은 읽기만 돼요.</p>}
      {closed && <div className="alert sky">이미 판정이 끝난 케이스예요 ({ko(CASE_STATUS, summary.status)}{summary.verdict ? ` · ${ko(VERDICT, summary.verdict)}` : ''}).</div>}
      <ErrorBox error={error} />
      {result && (
        <div className="alert sky">
          저장했어요. 케이스 {ko(CASE_STATUS, result.caseStatus)}, 조치 {ko(CASE_ACTION, result.action)} (관리자 기록 #{result.actionId}), 회원 상태 바뀐 계정 {result.membersChanged}개. 위험 점수에도 바로 반영됐어요.
        </div>
      )}
      <fieldset disabled={!can || closed} style={{ border: 0, padding: 0, margin: 0 }}>
        <label className="field"><span className="lbl">판정</span>
          <select value={verdict} onChange={(e) => setVerdict(e.target.value)}>
            {VERDICTS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </label>
        <label className="field"><span className="lbl">조치</span>
          <select value={action} onChange={(e) => setAction(e.target.value)}>
            {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </label>
        <label className="field"><span className="lbl">사유</span>
          <textarea rows={3} value={memo} onChange={(e) => setMemo(e.target.value)} placeholder="예: 같은 명의 4계정이 0.03초 안에 동시 진입·선점" />
          <span className="hint">5자 이상. 관리자 기록에 남아요.</span>
        </label>
        <ConfirmButton className="btn wide" confirm={`한 번 더 누르면 ${ko(CASE_ACTION, action)} 저장`} onConfirm={save} disabled={memo.trim().length < 5}>판정 저장</ConfirmButton>
      </fieldset>
    </>
  );
}

/** 연결 계정 개인정보. 관리자 화면이라 가리지 않는다 (길동현 결정 2026-12-01) */
function Accounts({ accounts }) {
  return (
    <>
      <h2 style={{ fontSize: 14 }}>연결 계정 정보</h2>
      <div style={{ overflowX: 'auto' }}>
        <table>
          <thead><tr><th>계정</th><th>회원</th><th>이름</th><th>휴대폰</th><th>이메일</th><th>상태</th></tr></thead>
          <tbody>
            {accounts.map((a) => (
              <tr key={a.memberId}>
                <td className="nw">{a.label}</td><td className="num">{a.memberId}</td><td className="nw">{a.name}</td>
                <td className="num nw">{a.phone || '—'}</td><td>{a.email}</td><td className="nw">{ko(MEMBER_STATUS, a.status)}</td>
              </tr>
            ))}
            {!accounts.length && <tr><td colSpan={6} className="mut">연결된 계정이 없어요.</td></tr>}
          </tbody>
        </table>
      </div>
    </>
  );
}

function ScoreChart({ points }) {
  const W = 1000;
  const H = 80;
  const t0 = Date.parse(points[0].at);
  const t1 = Date.parse(points[points.length - 1].at) || t0 + 1;
  const x = (t) => 30 + ((Date.parse(t) - t0) / Math.max(1, t1 - t0)) * (W - 40);
  const y = (s) => H - (Number(s) / 100) * (H - 6);
  return (
    <section className="panel">
      <h2>점수 변화 <span className="mut" style={{ fontWeight: 500 }}>risk_score_history · {points.length}번 계산</span></h2>
      <svg viewBox={`0 -4 ${W} ${H + 24}`} style={{ width: '100%', height: 'auto', display: 'block' }} role="img" aria-label={`점수 ${Math.round(points[0].score)}에서 ${Math.round(points[points.length - 1].score)}로`}>
        {[0, 60, 80, 100].map((v) => (
          <g key={v}>
            <line x1="30" x2={W} y1={y(v)} y2={y(v)} stroke={v === 80 ? 'var(--stop-t)' : 'var(--line2)'} />
            <text x="24" y={y(v) + 4} textAnchor="end" fontSize="11" fill="var(--faint)">{v}</text>
          </g>
        ))}
        <polyline fill="none" stroke="var(--stop)" strokeWidth="2.5" points={points.map((p) => `${x(p.at)},${y(p.score)}`).join(' ')} />
        {points.map((p) => <circle key={p.at} cx={x(p.at)} cy={y(p.score)} r="3.5" fill="var(--stop)" />)}
        <text x="30" y={H + 18} fontSize="12" fill="var(--mut)">{time(points[0].at)}</text>
        <text x={W} y={H + 18} fontSize="12" fill="var(--mut)" textAnchor="end">{time(points[points.length - 1].at)}</text>
      </svg>
    </section>
  );
}

/** Instant → 서울 시각 "10:00:00" (ms=true면 ".120"까지) */
function time(t, ms) {
  if (!t) return '';
  const d = new Date(t);
  const s = d.toLocaleTimeString('en-GB', { timeZone: 'Asia/Seoul' });
  return ms ? `${s}.${String(d.getMilliseconds()).padStart(3, '0')}` : s;
}
function gapText(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}초`;
  if (s < 3600) return `${Math.floor(s / 60)}분 ${s % 60 ? `${s % 60}초` : ''}`.trim();
  return `${Math.floor(s / 3600)}시간 ${Math.floor((s % 3600) / 60)}분`;
}

/**
 * 시험 계정(@loadtest.example.com — 매크로·k6가 만든 가짜 도메인) 로그인 정보. 가림 해제 없이 보인다.
 * 화면 매크로·k6 계정은 비밀번호 규칙이 공개 코드에 있어 서버가 같이 내려 준다 (TestAccounts.java).
 * 이 계정으로 로그인해 예매 내역·결제 막힘을 직접 확인할 때 쓴다. 진짜 회원은 여기 나오지 않는다
 */
function TestLogins({ accounts }) {
  const tests = accounts.filter((a) => a.testEmail);
  const copy = (t) => navigator.clipboard?.writeText(t).catch(() => {});
  return (
    <section className="panel" style={{ marginBottom: 12 }}>
      <h2 style={{ fontSize: 14 }}>
        <span className="grow">🤖 시험 계정 로그인 <span className="mut" style={{ fontWeight: 500 }}>매크로·k6가 만든 가짜 계정이라 가리지 않아요</span></span>
      </h2>
      {tests.map((a) => (
        <div key={a.memberId} className="row" style={{ flexWrap: 'wrap', gap: 8, fontSize: 13, padding: '5px 0', borderBottom: '1px solid var(--line2)' }}>
          <span className="faint">{a.label}</span>
          <code className="mono">{a.testEmail}</code>
          <button type="button" className="btn ghost sm" onClick={() => copy(a.testEmail)}>이메일 복사</button>
          {a.testPassword ? (
            <>
              <code className="mono">{a.testPassword}</code>
              <button type="button" className="btn ghost sm" onClick={() => copy(a.testPassword)}>비밀번호 복사</button>
            </>
          ) : <span className="mut">비밀번호 규칙을 모르는 시험 계정</span>}
        </div>
      ))}
      <p className="mut" style={{ fontSize: 12.5, margin: '6px 0 0' }}>
        이 브라우저로 로그인하면 이 브라우저 기기 ID로 들어가 기기 점수가 섞일 수 있어요. 확인만 하고 로그아웃하거나 사생활 보호 창을 쓰세요.
      </p>
    </section>
  );
}
