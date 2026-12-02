import { Button, Card, Empty, Select, Slider, Space, Tooltip, Typography } from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { get } from '../api/client.js';
import { seoulTime } from '../lib/time.js';
import Icon from './Icon.jsx';
import { BANDS, SPEEDS, build, defaultSpeed, fmtClock, series, stateAt, summary } from './queueReplay.js';
import { ApiError } from './ui-antd.jsx';

/**
 * A-04 "대기열 다시 보기" 카드. queue_log(MongoDB)를 시간축으로 다시 그려 줄이 어떻게 섰다가 빠졌는지,
 * 위험 점수가 높은 사람이 얼마나 뒤로 밀렸는지를 영상처럼 본다.
 *   GET /api/v1/admin/queue-log/runs/{runId}   최근 진입 2만 건 (배열 한 줄씩, 시각은 첫 진입 기준 ms)
 *
 * 줄 순서는 Redis와 같은 규칙(진입 시각 + penalty_ms, 같으면 번호표)으로 화면에서 다시 계산한다 → queueReplay.js.
 * 실시간 숫자가 아니라 기록이라 폴링하지 않고, [다시 읽기]를 누를 때만 새로 읽는다.
 */
const MAX_DOTS = 300; // 화면에 점으로 그리는 앞쪽 인원
const DOT = 14;
const GAP = 4;
const STEP_MS = 5000; // ←/→, 앞뒤 버튼

export default function QueueReplay({ runId }) {
  const [tl, setTl] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    if (!runId) return;
    setLoading(true);
    setError(null);
    try {
      setTl(await get(`/api/v1/admin/queue-log/runs/${runId}`));
    } catch (e) {
      setError(e);
    } finally {
      setLoading(false);
    }
  }, [runId]);

  useEffect(() => {
    setTl(null);
    load();
  }, [load]);

  const m = useMemo(() => (tl ? build(tl) : null), [tl]);

  return (
    <Card
      className="qr-card"
      style={{ marginTop: 16 }}
      title={
        <span title="queue_log(MongoDB) · 진입 한 번 = 문서 한 개 · 줄 순서는 진입 시각 + 위험 점수 패널티로 다시 계산">
          대기열 다시 보기
        </span>
      }
      extra={
        <Space size={10} wrap>
          {m && (
            <Typography.Text type="secondary" style={{ fontSize: 12.5 }}>
              진입 <span className="adm-num">{m.total.toLocaleString()}</span>건{m.truncated ? ' (최근 것만)' : ''} · MongoDB
            </Typography.Text>
          )}
          <Button size="small" onClick={load} loading={loading} icon={<Icon name="refresh" />}>다시 읽기</Button>
        </Space>
      }
    >
      {error && <ApiError error={error} style={{ marginBottom: 12 }} />}
      {!m && !error && <div style={{ height: 120 }} />}
      {m && !m.total && (
        <Empty description="이 운행의 대기열 기록(queue_log)이 아직 없어요. 사람들이 줄을 서면 쌓이고, [다시 읽기]로 볼 수 있어요." />
      )}
      {m && m.total > 0 && <Player m={m} />}
    </Card>
  );
}

function Player({ m }) {
  const [t, setT] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(() => defaultSpeed(m.span));
  const raf = useRef(0);

  useEffect(() => {
    setT(0);
    setPlaying(false);
    setSpeed(defaultSpeed(m.span));
  }, [m]);

  useEffect(() => {
    if (!playing) return undefined;
    let last = performance.now();
    const step = (now) => {
      const dt = (now - last) * speed;
      last = now;
      setT((cur) => {
        const next = cur + dt;
        if (next >= m.span) {
          setPlaying(false);
          return m.span;
        }
        return next;
      });
      raf.current = requestAnimationFrame(step);
    };
    raf.current = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf.current);
  }, [playing, speed, m]);

  const seek = useCallback((v) => setT(Math.max(0, Math.min(m.span, v))), [m.span]);
  const toggle = () => {
    if (!playing && t >= m.span) setT(0); // 끝에서 누르면 처음부터
    setPlaying((p) => !p);
  };
  const onKey = (e) => {
    if (e.target.closest('input, .ant-select, .ant-slider')) return;
    if (e.key === ' ') {
      e.preventDefault();
      toggle();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      seek(t - STEP_MS);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      seek(t + STEP_MS);
    }
  };

  const s = useMemo(() => stateAt(m, t, MAX_DOTS), [m, t]);
  const sum = useMemo(() => summary(m), [m]);

  return (
    <div className="qr" tabIndex={0} onKeyDown={onKey} aria-label="대기열 다시 보기. 스페이스 재생·멈춤, 왼쪽·오른쪽 화살표 5초 이동">
      <Timeline m={m} t={t} onSeek={seek} />

      <div className="qr-controls">
        <Space.Compact>
          <Tooltip title="처음으로"><Button aria-label="처음으로" onClick={() => seek(0)} icon={<Glyph d="M5 5h3v14H5zM20 5 9 12l11 7z" />} /></Tooltip>
          <Tooltip title="5초 뒤로 (←)"><Button aria-label="5초 뒤로" onClick={() => seek(t - STEP_MS)} icon={<Glyph d="M11 6 4 12l7 6zM20 6l-7 6 7 6z" />} /></Tooltip>
          <Button type="primary" aria-label={playing ? '멈춤' : '재생'} onClick={toggle} icon={<Glyph d={playing ? 'M7 5h4v14H7zM13 5h4v14h-4z' : 'M7 4l13 8-13 8z'} />}>
            {playing ? '멈춤' : '재생'}
          </Button>
          <Tooltip title="5초 앞으로 (→)"><Button aria-label="5초 앞으로" onClick={() => seek(t + STEP_MS)} icon={<Glyph d="M4 6l7 6-7 6zM13 6l7 6-7 6z" />} /></Tooltip>
          <Tooltip title="끝으로"><Button aria-label="끝으로" onClick={() => seek(m.span)} icon={<Glyph d="M16 5h3v14h-3zM4 5l11 7-11 7z" />} /></Tooltip>
        </Space.Compact>
        <Select
          aria-label="배속"
          value={speed}
          onChange={setSpeed}
          style={{ width: 104 }}
          options={SPEEDS.map((v) => ({ value: v, label: `${v}배속` }))}
        />
        <Slider
          className="qr-slider"
          min={0}
          max={m.span}
          step={100}
          value={t}
          onChange={(v) => {
            setPlaying(false);
            seek(v);
          }}
          tooltip={{ formatter: (v) => fmtClock(v) }}
        />
        <span className="qr-time adm-num">
          {fmtClock(t)} / {fmtClock(m.span)}
          <Typography.Text type="secondary" style={{ fontSize: 12, marginLeft: 8 }}>{seoulTime(new Date(m.t0 + t))}</Typography.Text>
        </span>
      </div>

      <div className="qr-stats">
        <Stat label="줄 선 사람" n={s.waiting} />
        <Stat label="점수로 밀린 사람" n={s.pushed} hint="지금 줄에 있는 사람 중 위험 점수 30 이상 (패널티로 뒤에 선 사람)" />
        <Stat label="입장 (누적)" n={s.admitted} />
        <Stat label="입장 속도" n={s.rate.toFixed(1)} unit="/초" hint="최근 5초" />
        <Stat label="이탈 · 시간 초과" n={`${s.left} · ${s.timeouts}`} />
        <Stat label="중복 대기 거절" n={s.rejected} hint="같은 명의(CI)·다른 운행 동시 대기" />
      </div>

      <Line line={s.line} waiting={s.waiting} t={t} />

      <div className="qr-legend">
        {BANDS.map((b) => (
          <span key={b.key}><i className={`qr-dot-mini b-${b.key}`} />{b.label}</span>
        ))}
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>점 하나 = 한 사람 · 왼쪽이 맨 앞 · 점에 마우스를 올리면 번호표·점수·밀린 칸</Typography.Text>
      </div>

      <BandTable rows={sum} />
    </div>
  );
}

/** 위쪽 그래프: 줄 인원(면)과 입장 수(막대). 누르거나 끌면 그 시각으로 */
function Timeline({ m, t, onSeek }) {
  const box = useRef(null);
  const [w, setW] = useState(800);
  useEffect(() => {
    const ro = new ResizeObserver(([e]) => setW(Math.max(260, Math.round(e.contentRect.width))));
    ro.observe(box.current);
    return () => ro.disconnect();
  }, []);
  const bins = Math.min(240, Math.max(60, Math.round(w / 4)));
  const data = useMemo(() => series(m, bins), [m, bins]);
  const H = 96;
  const top = Math.max(1, ...data.map((d) => d.waiting));
  const topA = Math.max(1, ...data.map((d) => d.admitted));
  const x = (ms) => (ms / m.span) * w;
  const y = (v) => H - 4 - (v / top) * (H - 14);
  const area = `M0,${H - 4} ` + data.map((d) => `L${x(d.t).toFixed(1)},${y(d.waiting).toFixed(1)}`).join(' ') + ` L${w},${H - 4} Z`;
  const bw = Math.max(1, w / bins - 1);

  const drag = useRef(false);
  const at = (e) => {
    const r = box.current.getBoundingClientRect();
    onSeek(((e.clientX - r.left) / r.width) * m.span);
  };
  return (
    <div
      ref={box}
      className="qr-timeline"
      onPointerDown={(e) => {
        drag.current = true;
        e.currentTarget.setPointerCapture(e.pointerId);
        at(e);
      }}
      onPointerMove={(e) => drag.current && at(e)}
      onPointerUp={() => (drag.current = false)}
      role="slider"
      aria-label="재생 위치 (그래프)"
      aria-valuemin={0}
      aria-valuemax={Math.round(m.span / 1000)}
      aria-valuenow={Math.round(t / 1000)}
    >
      <svg width={w} height={H} style={{ display: 'block' }}>
        <path d={area} fill="var(--sign-t)" stroke="var(--amber-d)" strokeWidth="1.2" />
        {data.map((d, i) =>
          d.admitted ? (
            <rect key={i} x={x(d.t) - bw} y={H - 4 - (d.admitted / topA) * 22} width={bw} height={(d.admitted / topA) * 22} fill="var(--go)" opacity="0.7" />
          ) : null,
        )}
        {m.rejected.map((r, i) => (
          <line key={`r${i}`} x1={x(r)} x2={x(r)} y1={H - 4} y2={H} stroke="var(--stop)" />
        ))}
        <rect x={x(t)} y={0} width={w - x(t)} height={H} fill="var(--card)" opacity="0.55" />
        <line x1={x(t)} x2={x(t)} y1={0} y2={H} stroke="var(--ink)" strokeWidth="2" />
        <text x={4} y={12} fontSize="11" fill="var(--faint)">줄 최대 {top.toLocaleString()}명</text>
      </svg>
      <div className="qr-tl-legend">
        <span><i style={{ background: 'var(--sign-t)', border: '1px solid var(--amber-d)' }} />줄 인원</span>
        <span><i style={{ background: 'var(--go)' }} />입장</span>
        <span><i style={{ background: 'var(--stop)', width: 2 }} />중복 거절</span>
      </div>
    </div>
  );
}

/**
 * 줄. 앞에서부터 MAX_DOTS명을 칸에 채운다. 점마다 key가 같으면 같은 DOM이라, 순번이 바뀌면
 * transform 전환으로 미끄러지듯 옮겨 간다 (앞사람이 입장하면 한 칸씩 당겨지고, 패널티가 있는 사람은 뒤에 남는다).
 */
function Line({ line, waiting, t }) {
  const box = useRef(null);
  const [w, setW] = useState(800);
  useEffect(() => {
    const ro = new ResizeObserver(([e]) => setW(Math.max(200, Math.round(e.contentRect.width))));
    ro.observe(box.current);
    return () => ro.disconnect();
  }, []);
  const cols = Math.max(8, Math.floor((w + GAP) / (DOT + GAP)));
  const rows = Math.max(1, Math.ceil(Math.min(line.length, MAX_DOTS) / cols));
  const more = waiting - line.length;
  return (
    <div className="qr-line-wrap">
      <div className="qr-gate" title="맨 앞 → 입장">입장<br />◀</div>
      <div ref={box} className="qr-line" style={{ height: rows * (DOT + GAP) }}>
        {line.map((x, i) => {
          const r = Math.floor(i / cols);
          const c = i % cols;
          const tip = `${i + 1}번째 · 회원 ${x.member} · 번호표 ${x.ticket} · 위험 점수 ${x.risk ?? 0}` +
            (x.penalty ? ` · 패널티 ${Math.round(x.penalty / 1000)}초` : '') +
            (x.push ? ` · 진입 때 ${x.push}칸 밀림` : '') + ` · ${fmtClock(t - x.e)} 대기 중`;
          return (
            <span
              key={x.id}
              className={`qr-dot b-${x.band}`}
              style={{ transform: `translate(${c * (DOT + GAP)}px, ${r * (DOT + GAP)}px)` }}
              title={tip}
            />
          );
        })}
        {!line.length && <span className="qr-empty">이 시각엔 줄이 비어 있어요</span>}
      </div>
      {more > 0 && <div className="qr-more adm-num">뒤에 {more.toLocaleString()}명 더</div>}
    </div>
  );
}

function BandTable({ rows }) {
  return (
    <div className="qr-table-wrap">
      <table className="qr-table">
        <caption>불러온 구간 전체 · 위험 점수대별</caption>
        <thead>
          <tr><th>위험 점수</th><th>진입</th><th>진입 때 평균 밀린 칸</th><th>입장</th><th>평균 대기 (입장한 사람)</th></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key}>
              <td><i className={`qr-dot-mini b-${r.key}`} />{r.label}</td>
              <td className="adm-num">{r.n.toLocaleString()}</td>
              <td className="adm-num">{r.push == null ? '—' : `${r.push >= 0 ? '+' : ''}${r.push.toFixed(1)}칸`}</td>
              <td className="adm-num">{r.admitted.toLocaleString()}</td>
              <td className="adm-num">{r.waitMs == null ? '—' : fmtClock(r.waitMs)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Stat({ label, n, unit, hint }) {
  return (
    <div className="qr-stat" title={hint}>
      <span className="qr-stat-l">{label}</span>
      <span className="qr-stat-n adm-num">{typeof n === 'number' ? n.toLocaleString() : n}{unit && <small>{unit}</small>}</span>
    </div>
  );
}

function Glyph({ d }) {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true" style={{ verticalAlign: -2 }}>
      <path d={d} fill="currentColor" />
    </svg>
  );
}

